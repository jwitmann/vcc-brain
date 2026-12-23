import {
  FAILURE_BACKOFF_VERSION,
  failureBackoffClear,
  failureBackoffSet,
} from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { anchorEstimator, type StepTokenCounts } from "@jwitmann/vcc-brain-core/context/tokens";
import { evaluateTrigger, type TriggerKind } from "@jwitmann/vcc-brain-core/context/triggers";
import type { Context } from "@opencode/plugin/promise/plugin";

import { createOpenCodeCacheStepEmitter } from "./cache-step.ts";
import { toTriggerConfig } from "./context-config.ts";
import {
  type ContextManagementDeps,
  type ContextRuntime,
  ensureRefusalReceipt,
  ensureSessionHydrated,
  isContextStale,
  PENDING_CAUSE_TTL_MS,
  reportReceiptFailureOnce,
  sessionRuntime,
  shouldSuppressCompactionRequest,
} from "./runtime.ts";

// Subscribes to the host event stream: the completion trigger fires on the
// host's terminal-run signal, and every finished step re-anchors the token
// estimator on provider counts. Only the succeeded sibling is handled; the
// failed and interrupted siblings are separate events and are never
// subscribed, so failed runs never compact.

const EXECUTION_SUCCEEDED = "session.execution.succeeded";
const STEP_ENDED = "session.step.ended";
const COMPACTION_FAILED = "session.compaction.failed";
const COMPACTION_ENDED = "session.compaction.ended";

// One silent stream death earns a single resubscribe; a second one ends
// triggering for the process lifetime with a terminal line. Without this
// bound a flapping host would resubscribe forever, and without any
// resubscribe one throw would silently stop completion triggering and
// estimator anchoring.
const MAX_RESUBSCRIBES = 1;

// Runs as a background loop; a dead or failed stream must not take the
// plugin down with it. The caller passes an AbortSignal tied to plugin
// teardown: the stream is created with that signal so the host closes it on
// unload, and the loop also exits when a superseding setup marks this
// generation stale (a reload without disposal would otherwise leave two
// loops consuming the same stream with separate dedup state, firing every
// task-complete compaction twice — the double-compact loop).
export function registerCompletionTrigger(
  context: Context,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
  options?: { readonly signal?: AbortSignal },
): void {
  const resubscribe = () =>
    context.event.subscribe(options?.signal !== undefined ? { signal: options.signal } : undefined);
  const emitCacheStep = createOpenCodeCacheStepEmitter(context, deps, runtime);
  void consume(
    resubscribe(),
    deps,
    options?.signal,
    resubscribe,
    MAX_RESUBSCRIBES,
    async raw => {
      // Existing completion decisions run first and never depend on cache-step
      // telemetry. `registerStepTracking` (refresh-only path while context
      // management is off) calls `handleStepEnded` directly and never reaches
      // this emitter.
      await dispatchEvent(raw, deps, runtime);
      await emitCacheStep(raw);
    },
    () => reportReceiptFailureOnce(runtime, deps, null, "event-stream"),
  );
}

// Step-only tracking for preamble refresh without context management: records
// step tokens for cache-coldness checks without evaluating triggers or
// requesting compactions. lastOutboundLocalTokens stays null in this mode so
// the estimator scale stays 1 rather than tokenizing every refresh request.
// The completion trigger handles task-complete requests when context
// management is on. Shares the same
// single-resubscribe stream loop; exhaustion surfaces through the error
// channel like any other stream death.
export function registerStepTracking(
  context: Context,
  deps: Pick<ContextManagementDeps, "isBrainAvailable" | "isCurrent" | "reportReceiptFailure">,
  runtime: ContextRuntime,
  options?: { readonly signal?: AbortSignal },
): void {
  const resubscribe = () =>
    context.event.subscribe(options?.signal !== undefined ? { signal: options.signal } : undefined);
  void consume(
    resubscribe(),
    deps,
    options?.signal,
    resubscribe,
    MAX_RESUBSCRIBES,
    async raw => {
      const event = asHostEvent(raw);
      if (event !== null && event.type === STEP_ENDED) {
        handleStepEnded(event.sessionID, event.tokens, deps, runtime);
      }
    },
    () => reportReceiptFailureOnce(runtime, deps, null, "event-stream"),
  );
}

async function consume(
  stream: AsyncIterable<unknown>,
  deps: Pick<ContextManagementDeps, "isCurrent">,
  signal: AbortSignal | undefined,
  resubscribe: () => AsyncIterable<unknown>,
  attemptsLeft: number,
  dispatch: (raw: unknown) => Promise<void>,
  onExhausted: () => void,
): Promise<void> {
  try {
    for await (const raw of stream) {
      if (signal?.aborted === true || isContextStale(deps)) {
        return;
      }
      await dispatch(raw).catch(() => undefined);
    }
  } catch {
    // The stream threw. Teardown and stale generations end quietly; only a
    // live generation earns the single resubscribe, and exhaustion surfaces
    // through the error channel rather than failing silently.
    if (signal?.aborted === true || isContextStale(deps)) {
      return;
    }
    if (attemptsLeft <= 0) {
      onExhausted();
      return;
    }
    let next: AsyncIterable<unknown>;
    try {
      next = resubscribe();
    } catch {
      onExhausted();
      return;
    }
    await consume(next, deps, signal, resubscribe, attemptsLeft - 1, dispatch, onExhausted);
  }
}

// Exported for tests. Unknown shapes (future event kinds, malformed payloads)
// are ignored, never fatal.
export async function dispatchEvent(
  raw: unknown,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): Promise<void> {
  if (isContextStale(deps)) {
    return;
  }
  const event = asHostEvent(raw);
  if (event === null) {
    return;
  }

  // Only the completion path reads trigger state, so only it hydrates.
  // Step anchoring needs just the in-memory entry; ignored event kinds
  // need nothing and pay no disk read.
  if (event.type === EXECUTION_SUCCEEDED) {
    if (event.sessionID !== undefined) {
      await ensureSessionHydrated(deps.stateDirectory, runtime, event.sessionID);
      // A reload may have landed during hydration: re-check before the
      // trigger evaluation records anything in the shared runtime.
      if (isContextStale(deps)) {
        return;
      }
    }
    await handleExecutionSucceeded(event.sessionID, deps, runtime);
  } else if (event.type === STEP_ENDED) {
    handleStepEnded(event.sessionID, event.tokens, deps, runtime);
  } else if (event.type === COMPACTION_FAILED) {
    await handleCompactionFailed(event.sessionID, deps, runtime);
  } else if (event.type === COMPACTION_ENDED) {
    await handleCompactionEnded(event.sessionID, deps, runtime);
  }
}

async function handleExecutionSucceeded(
  sessionID: string | undefined,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): Promise<void> {
  if (sessionID === undefined) {
    return;
  }
  if (!deps.isBrainAvailable(sessionID)) {
    await ensureRefusalReceipt(deps.stateDirectory, runtime, sessionID, deps);
    return;
  }

  const session = sessionRuntime(runtime, sessionID);
  const estimate = session.lastEstimate;
  if (estimate === null) {
    // No request observed yet for this session; nothing to evaluate.
    return;
  }

  const decision = evaluateTrigger(
    session.triggerState,
    "task-complete",
    estimate,
    session.windowTokens ?? 0,
    toTriggerConfig(deps.config),
  );
  session.triggerState = decision.state;
  if (decision.fire === null) {
    return;
  }
  if (shouldSuppressCompactionRequest(session, estimate, session.windowTokens ?? 0, Date.now())) {
    // The host already failed a compaction at this estimate: re-requesting
    // would add a second driver to its retry loop. The fired state above
    // stays recorded, so dedup math resumes from the latest estimate.
    return;
  }

  // No receipt here: the compaction hook records the compaction itself when
  // it executes, with the estimate over the actual request. A requested but
  // never-executed compaction leaves no record.
  deps.requestCompaction(sessionID, "task-complete");
}

function handleStepEnded(
  sessionID: string | undefined,
  tokens: StepTokenCounts | undefined,
  deps: Pick<ContextManagementDeps, "isBrainAvailable">,
  runtime: ContextRuntime,
): void {
  if (sessionID === undefined || tokens === undefined) {
    return;
  }
  if (!deps.isBrainAvailable(sessionID)) {
    return;
  }

  // The step's provider total covers the most recent outbound request whose
  // local size the context hook recorded, so their ratio calibrates the next
  // untrimmed estimate. Raw counts also feed cache-coldness checks for preamble
  // refresh. Without a recorded local outbound size the anchor stays at scale 1.
  const session = sessionRuntime(runtime, sessionID);
  session.lastStepTokens = tokens;
  session.estimator = anchorEstimator(
    tokens.input + tokens.cacheRead + tokens.cacheWrite,
    session.lastOutboundLocalTokens,
  );
}

async function handleCompactionFailed(
  sessionID: string | undefined,
  deps: Pick<ContextManagementDeps, "stateDirectory" | "reportReceiptFailure" | "isCurrent">,
  runtime: ContextRuntime,
): Promise<void> {
  if (sessionID === undefined) {
    return;
  }
  const session = sessionRuntime(runtime, sessionID);
  if (session.lastEstimate === null) {
    // No request observed yet for this session, so nothing we would
    // re-request: stamping a zero estimate would only block the first
    // legitimate request for the cooldown window.
    return;
  }
  // The backoff must survive a restart mid-cooldown, or the fresh process
  // re-requests and rejoins the host's retry loop. Best-effort: a failed
  // write resolves through the receipt channel, the in-memory stamp still
  // covers this process. The in-memory mutation lands after the await with
  // a staleness re-check, so a reload inside the write window cannot leave
  // a phantom stamp on the live generation's runtime.
  const at = Date.now();
  const estimate = session.lastEstimate;
  const written = await failureBackoffSet(deps.stateDirectory, {
    version: FAILURE_BACKOFF_VERSION,
    session_id: sessionID,
    at,
    estimate,
  });
  if (isContextStale(deps)) {
    return;
  }
  session.lastCompactionFailure = { at, estimate };
  if (!written.ok) {
    reportReceiptFailureOnce(runtime, deps, sessionID, "compact");
  }
}

async function handleCompactionEnded(
  sessionID: string | undefined,
  deps: Pick<ContextManagementDeps, "stateDirectory" | "reportReceiptFailure" | "isCurrent">,
  runtime: ContextRuntime,
): Promise<void> {
  if (sessionID === undefined) {
    return;
  }
  // Clear the disk record first, then re-check staleness before touching
  // memory: a reload inside the clear window must not wipe the live
  // generation's suppression.
  const cleared = await failureBackoffClear(deps.stateDirectory, sessionID);
  if (isContextStale(deps)) {
    return;
  }
  sessionRuntime(runtime, sessionID).lastCompactionFailure = null;
  if (!cleared.ok) {
    reportReceiptFailureOnce(runtime, deps, sessionID, "compact");
  }
}

// Requests a host compaction. session.compact exists on the client but the
// plugin type Pick predates it, so the call goes through a narrow cast. Shared
// by the context hook and the completion trigger so index.ts stays trivial.
// The cause is recorded only when the request is actually dispatched; a host
// that predates session.compact or rejects the call leaves no entry, so a
// later host-initiated compaction is still labeled manual. Returns true only
// when this call dispatched a compaction request (false when session.compact
// is unavailable or an outstanding request is still within its TTL).
export function requestSessionCompaction(
  context: Context,
  runtime: ContextRuntime,
  sessionID: string,
  cause: TriggerKind,
): boolean {
  const session = context.session as unknown as {
    compact?: (input: { sessionID: string }) => Promise<unknown>;
  };
  if (typeof session.compact !== "function") {
    return false;
  }
  const outstanding = runtime.pendingCauses.get(sessionID);
  if (outstanding !== undefined && Date.now() - outstanding.at <= PENDING_CAUSE_TTL_MS) {
    // A request is already outstanding with an unknown outcome; the failure
    // path reports back through the event stream, so a second admission
    // would only stack another driver on the host's retry loop.
    return false;
  }
  runtime.pendingCauses.set(sessionID, { cause, at: Date.now() });
  void session.compact({ sessionID }).catch(() => {
    runtime.pendingCauses.delete(sessionID);
  });
  return true;
}

type HostEvent = {
  readonly type: string;
  readonly sessionID: string | undefined;
  readonly tokens: StepTokenCounts | undefined;
};

function asHostEvent(raw: unknown): HostEvent | null {
  if (typeof raw !== "object" || raw === null || !("type" in raw)) {
    return null;
  }
  const type = raw.type;
  if (typeof type !== "string") {
    return null;
  }

  const data = "data" in raw && typeof raw.data === "object" && raw.data !== null ? raw.data : null;
  const sessionID =
    data !== null && "sessionID" in data && typeof data.sessionID === "string"
      ? data.sessionID
      : undefined;

  return { type, sessionID, tokens: readStepTokens(data) };
}

function readStepTokens(data: object | null): StepTokenCounts | undefined {
  if (data === null || !("tokens" in data)) {
    return undefined;
  }
  const tokens = data.tokens;
  if (typeof tokens !== "object" || tokens === null) {
    return undefined;
  }

  const input = readCount(tokens, "input");
  const output = readCount(tokens, "output");
  const reasoning = readCount(tokens, "reasoning");
  const cache =
    "cache" in tokens && typeof tokens.cache === "object" && tokens.cache !== null
      ? tokens.cache
      : null;
  const cacheRead = cache === null ? null : readCount(cache, "read");
  const cacheWrite = cache === null ? null : readCount(cache, "write");

  if (
    input === null
    || output === null
    || reasoning === null
    || cacheRead === null
    || cacheWrite === null
  ) {
    return undefined;
  }
  return { input, output, reasoning, cacheRead, cacheWrite };
}

function readCount(record: object, key: string): number | null {
  if (!(key in record)) {
    return null;
  }
  const value: unknown = (record as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
