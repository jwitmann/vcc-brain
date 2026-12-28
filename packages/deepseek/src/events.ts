import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { failureBackoffClear } from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { evaluateTrigger } from "@jwitmann/vcc-brain-core/context/triggers";

import { type ContextManagementConfig, toTriggerConfig } from "./config.ts";
import { maybePruneToolResults, type ToolResultPrunerLike } from "./prune.ts";
import {
  type DshDeps,
  type DshRuntime,
  ensureRefusalReceipt,
  ensureSessionHydrated,
  isDshStale,
  PENDING_CAUSE_TTL_MS,
  persistCompactionFailure,
  reportReceiptFailureOnce,
  sessionRuntime,
  shouldSuppressCompactionRequest,
} from "./runtime.ts";

// `dsh-compaction-vcc` `COMPILER_PROVIDER` provenance written on summary events.
const DSH_VCC_PROVIDER = "dsh-compaction-vcc";

// Single observer on `session/event` (post-commit feed). DSH has no stream
// to die, so unlike the opencode port there is no resubscribe bound:
// teardown is effect disposal. Failures are contained per event; the
// observer never throws into the host.
//
// Observed (all via the durable log, so exactly what landed in history):
// - tool/call + tool/result join by callId for the brain-update counter.
// - assistant/message usage for the refresh cold-cache check.
// - turn/end{completed} for trigger evaluation (failed/error turns never
//   compact — parity with opencode's succeeded-only subscription).
// - compaction/summary + compaction/end for receipts, failure backoff, and
//   the preamble-refresh pending flag.

export type TokenMeterLike = {
  measure(session: unknown): {
    readonly totalTokens: number;
    readonly nodes?: readonly { readonly tokens?: unknown }[];
  };
  contextPressure(session: unknown): { readonly contextWindow?: number };
};

export type EventsDeps = DshDeps & {
  readonly config: ContextManagementConfig;
  // Resolved per evaluation, never cached here: the meter starts with the
  // session's agent scope, so an early miss must not pin the failure. Either
  // source suffices; absent both skips evaluation without stashing.
  readonly tokenMeter?: TokenMeterLike;
  // Optional per-project override: resolves the effective block for a
  // session project. Absent = profile block (pre-override behavior).
  readonly resolveConfig?: (projectDirectory: string) => Promise<ContextManagementConfig>;
  readonly meterForSession?: (sessionId: string) => TokenMeterLike | null;
  // Optional per-session host toolResultPruner resolver (preset isolate realm
  // first, then agent scope, then root). `toolResultPruner` is the static
  // fallback used by tests. Absent everywhere skips pruning without blocking
  // trigger evaluation.
  readonly prunerForSession?: (sessionId: string) => ToolResultPrunerLike | null;
  readonly toolResultPruner?: ToolResultPrunerLike;
};

export function registerSessionObservers(
  context: Context,
  deps: EventsDeps,
  runtime: DshRuntime,
  cacheStep: ((rawSession: unknown, rawEvent: unknown) => Promise<void>) | null,
): void {
  context.on("session/event", (rawSession: unknown, rawEvent: unknown) => {
    const session = asSession(rawSession);
    // Log-only live `cache-step` handling consumes or clears its pending
    // baseline synchronously inside the call before its first `await`, so
    // running it first covers `turn/end` cleanup without changing turn/end
    // stash tracking or letting `dispatchSessionEvent` depend on it. Only
    // `assistant/message` emits; `turn/end` and refresh-only flows never emit.
    if (cacheStep !== null) {
      void cacheStep(rawSession, rawEvent).catch(() => undefined);
    }
    if (session !== null && asEvent(rawEvent)?.type === "turn/end") {
      // Track turn/end dispatch so an immediately following agent/status
      // idle listener can await the stash instead of racing it. The tracked
      // promise never rejects; only the latest tracked promise clears itself.
      const state = sessionRuntime(runtime, session.id);
      const tracked: Promise<void> = dispatchSessionEvent(rawSession, rawEvent, deps, runtime)
        .catch(() => undefined)
        .finally(() => {
          if (state.triggerStashInFlight === tracked) state.triggerStashInFlight = null;
        });
      state.triggerStashInFlight = tracked;
      void tracked;
      return;
    }
    void dispatchSessionEvent(rawSession, rawEvent, deps, runtime).catch(() => undefined);
  });
}

type SessionRef = { readonly id: string };

function asSession(value: unknown): SessionRef | null {
  if (typeof value !== "object" || value === null || !("id" in value)) return null;
  const id = (value as Record<string, unknown>).id;
  return typeof id === "string" ? { id } : null;
}

type EventRef = { readonly type: string; readonly data: Record<string, unknown> };

function asEvent(value: unknown): EventRef | null {
  if (typeof value !== "object" || value === null || !("type" in value)) return null;
  const type = (value as Record<string, unknown>).type;
  if (typeof type !== "string") return null;
  const raw = (value as Record<string, unknown>).data;
  const data = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return { type, data };
}

// Exported for tests. Unknown shapes (future event kinds, malformed
// payloads) are ignored, never fatal.
export async function dispatchSessionEvent(
  rawSession: unknown,
  rawEvent: unknown,
  deps: EventsDeps,
  runtime: DshRuntime,
): Promise<void> {
  if (isDshStale(deps)) return;
  const session = asSession(rawSession);
  const event = asEvent(rawEvent);
  if (session === null || event === null) return;

  switch (event.type) {
    case "tool/call": {
      const callId = typeof event.data.callId === "string" ? (event.data.callId as string) : null;
      const name = typeof event.data.name === "string" ? (event.data.name as string) : null;
      if (callId === null || name === null) return;
      sessionRuntime(runtime, session.id).pendingCallNames.set(callId, name);
      return;
    }
    case "tool/result": {
      const message = event.data.message;
      const toolCallId =
        typeof message === "object"
        && message !== null
        && "toolCallId" in message
        && typeof (message as Record<string, unknown>).toolCallId === "string"
          ? ((message as Record<string, unknown>).toolCallId as string)
          : null;
      if (toolCallId === null) return;
      sessionRuntime(runtime, session.id).completedCallIds.add(toolCallId);
      return;
    }
    case "assistant/message": {
      // DSH records provider usage on the event payload, beside the message.
      const usage = event.data.usage;
      if (usage === undefined || usage === null || typeof usage !== "object") return;
      const entry = sessionRuntime(runtime, session.id);
      const cacheRead = (usage as Record<string, unknown>).cacheReadTokens;
      entry.lastStepCacheRead =
        typeof cacheRead === "number" && Number.isFinite(cacheRead) ? cacheRead : 0;
      return;
    }
    case "turn/end": {
      await handleTurnEnd(session.id, rawSession, event.data, deps, runtime);
      return;
    }
    case "compaction/summary": {
      // A summary landed; the checkpoint follows in compaction/end. Stash
      // the writer provenance for the end receipt's engine attribution —
      // the only record of which backend (vcc or basic) compiled.
      const provider = typeof event.data.provider === "string" ? event.data.provider : null;
      const model = typeof event.data.model === "string" ? event.data.model : null;
      const state = sessionRuntime(runtime, session.id);
      if (provider === DSH_VCC_PROVIDER) state.vccBackendSeen = true;
      if (provider !== null && model !== null) {
        state.lastCompactionSource = { provider, model };
      }
      return;
    }
    case "compaction/end": {
      await handleCompactionEnd(session.id, rawSession, event.data, deps, runtime).catch(
        () => undefined,
      );
      return;
    }
    default:
      return;
  }
}

async function handleTurnEnd(
  sessionId: string,
  rawSession: unknown,
  data: Record<string, unknown>,
  deps: EventsDeps,
  runtime: DshRuntime,
): Promise<void> {
  const reason = data.reason;
  const kind =
    typeof reason === "object" && reason !== null && "kind" in reason
      ? ((reason as Record<string, unknown>).kind as unknown)
      : null;
  if (kind !== "completed") return;
  const effectiveConfig = await effectiveContextConfig(deps, rawSession);
  if (!effectiveConfig.enabled) return;

  await ensureSessionHydrated(deps.stateDirectory, runtime, sessionId);
  if (isDshStale(deps)) return;

  if (!deps.isBrainAvailable(sessionId)) {
    await ensureRefusalReceipt(deps.stateDirectory, runtime, sessionId, deps);
    return;
  }

  // The meter resolves per evaluation and is never cached here: a miss
  // skips evaluation without stashing, so the next turn/end retries once
  // the agent scope has cached the service (self-healing on startup).
  const meter = deps.meterForSession?.(sessionId) ?? deps.tokenMeter ?? null;
  if (meter === null) return;

  // Host numbers are validated: one malformed reading must not poison the
  // session's estimate or receipts for its lifetime.
  let estimate: number;
  let window: number | null;
  let measurement: ReturnType<TokenMeterLike["measure"]>;
  try {
    measurement = meter.measure(rawSession);
    estimate = measurement.totalTokens;
    const rawWindow = meter.contextPressure(rawSession).contextWindow;
    if (!Number.isFinite(estimate)) return;
    window = rawWindow === undefined ? null : Number.isFinite(rawWindow) ? rawWindow : null;
  } catch {
    return;
  }

  const session = sessionRuntime(runtime, sessionId);
  // Opt-in active tool-result pruning runs before trigger evaluation on the
  // same completed turn/end (outside the session/event publication boundary
  // because effectiveContextConfig/hydration above awaited) so pressure
  // relieved by pruning never triggers a redundant compaction.
  const prunePass = effectiveConfig.pruneToolResults
    ? maybePruneToolResults(
        {
          session: rawSession,
          sessionId,
          config: effectiveConfig,
          pruner: deps.prunerForSession?.(sessionId) ?? deps.toolResultPruner ?? null,
          meter,
          estimate,
          window,
          now: Date.now(),
        },
        deps,
        runtime,
      )
    : null;
  if (prunePass !== null) estimate = prunePass.postEstimate;
  const pruneReceipt = prunePass?.receipt ?? null;
  // Commit measurement, dedup state, and compaction intent synchronously from
  // the post-prune estimate before any receipt I/O: awaiting the prune receipt
  // write above this block would let an interleaved compaction/end land its
  // post-cut estimate and clear `pendingCompaction` mid-write, only to be
  // clobbered when this handler resumes with pre-cut numbers.
  session.lastEstimate = estimate;
  session.contextWindow = window;

  // Backstop (no dsh-compaction-vcc detected): both candidate sets share one
  // dedup store, `request` (ratio, hard-cap) then `task-complete` (floor),
  // with pressure winning ties. Under dsh-compaction-vcc coexistence the
  // backend self-schedules pressure on agent/pre-step, so Brain stands down
  // `request` pressure and evaluates only `task-complete`.
  const triggerConfig = toTriggerConfig(effectiveConfig);
  const vccBackend =
    session.vccBackendSeen || session.lastCompactionSource?.provider === DSH_VCC_PROVIDER;
  const decision = vccBackend
    ? evaluateTrigger(session.triggerState, "task-complete", estimate, window ?? 0, triggerConfig)
    : (() => {
        const pressure = evaluateTrigger(
          session.triggerState,
          "request",
          estimate,
          window ?? 0,
          triggerConfig,
        );
        const complete = evaluateTrigger(
          pressure.state,
          "task-complete",
          estimate,
          window ?? 0,
          triggerConfig,
        );
        return pressure.fire !== null ? pressure : complete;
      })();
  session.triggerState = decision.state;
  if (
    decision.fire !== null
    && (decision.fire !== "task-complete"
      || estimateTaskCompleteSpanTokens(
        estimate,
        // Pruning replaced surface tool results after the measurement above:
        // stale pre-prune node prices must not price a post-prune span.
        prunePass === null ? measurement.nodes : undefined,
        effectiveConfig.compactTailReserveTokens,
      ) >= effectiveConfig.compactMinSpanTokens)
    && !shouldSuppressCompactionRequest(session, estimate, window ?? 0, Date.now())
  ) {
    // Intent only. The cause is recorded by our enforcer at the dispatch
    // site: a stashed-but-never-enforced intent must never mislabel a later
    // host-initiated compaction. The stash expires on read.
    session.pendingCompaction = { cause: decision.fire, estimate, at: Date.now() };
  }

  if (pruneReceipt !== null && !isDshStale(deps)) {
    const written = await appendReceipt(
      join(deps.stateDirectory, "context-log"),
      sessionId,
      pruneReceipt,
    );
    if (!written.ok) reportReceiptFailureOnce(runtime, deps, sessionId, "prune");
  }
}

async function handleCompactionEnd(
  sessionId: string,
  rawSession: unknown,
  data: Record<string, unknown>,
  deps: EventsDeps,
  runtime: DshRuntime,
): Promise<void> {
  const session = sessionRuntime(runtime, sessionId);
  // Consume our recorded cause synchronously before the first await: the
  // session/event listener is detached, so the dispatching attempt can
  // resolve while this handler is still awaiting I/O below. Capturing here
  // guarantees the receipt reads this attempt's cause (and disabled or
  // failed cuts never leak a stale cause onto a later manual cut).
  const pending = runtime.pendingCauses.get(sessionId);
  runtime.pendingCauses.delete(sessionId);
  const error = data.error;
  if (typeof error === "string" && error.length > 0) {
    // Active direct Brain compactNow attempt: compactSurfaceRegion appends
    // this error compaction/end BEFORE compactNow rejects with its typed
    // code ("cancelled" for user cancel vs "summary"/"commit"/etc. for
    // faults). Delegate backoff to the awaiting caller in pre-step.ts which
    // knows the exact code — writing backoff here would stamp user cancels
    // and race the caller's microtasks. Runs synchronously before any await.
    if (session.compactNowAttempt !== null) {
      session.compactNowAttempt.errorEndSeen = true;
      return;
    }
    // The summary stash is deliberately kept: a post-failure retry runs
    // under the same backend, so a later success without a fresh summary
    // still attributes correctly.
    if (session.lastEstimate !== null) {
      await persistCompactionFailure(
        deps.stateDirectory,
        runtime,
        deps,
        sessionId,
        Date.now(),
        session.lastEstimate,
      );
      // A reload inside the write window must not wipe a live
      // generation's freshly stashed intent.
      if (isDshStale(deps)) return;
    }
    session.pendingCompaction = null;
    return;
  }
  // The attempt resolved: the backoff served its purpose. Both memory and
  // the disk record clear, so a restart after this point behaves
  // unsuppressed. The memory clear lands after the await behind a staleness
  // re-check; a clear failure reports once and compactions continue.
  // Skipping the receipt below when stale is safe: every live setup holds
  // its own event subscription, so the live generation processes the same
  // `compaction/end` and writes the receipt; a torn-down generation never
  // reaches this handler at all.
  const cleared = await failureBackoffClear(deps.stateDirectory, sessionId);
  if (isDshStale(deps)) return;
  session.lastCompactionFailure = null;
  // A landed compaction cut rewrote the surface: post-cut surface starts a
  // fresh prune growth band.
  session.lastPruneTokens = null;
  if (!cleared.ok) reportReceiptFailureOnce(runtime, deps, sessionId, "compact");
  session.pendingCompaction = null;
  // The checkpoint rewrote history: refresh the preamble without gates.
  session.preambleRefreshPending = true;
  // Attribute the engine from the summary provenance stashed above: the VCC
  // backend reports its own provider route, anything else went through a
  // model summarizer. Consumed once, like the receipt cause.
  const source = session.lastCompactionSource;
  session.lastCompactionSource = null;
  const engine =
    source === null ? "unknown" : source.provider === DSH_VCC_PROVIDER ? "vcc" : "shaped";

  // Price the receipt off a fresh host measurement: mid-turn pressure
  // compactions land before any turn/end evaluation, so lastEstimate may
  // still be null here. Best-effort; a failed read keeps the prior value.
  // The meter resolves per event like the turn/end path; a miss keeps the
  // prior estimate.
  const meter = deps.meterForSession?.(sessionId) ?? deps.tokenMeter ?? null;
  if (meter !== null) {
    try {
      const measured = meter.measure(rawSession).totalTokens;
      if (Number.isFinite(measured)) session.lastEstimate = measured;
    } catch {
      // Keep the prior estimate; the receipt below clamps regardless.
    }
  }

  // Best-effort audit trail. The cause was captured above from our own
  // enforcer's pendingCauses entry; a host-initiated compaction (or an
  // expired entry past its TTL) is labeled manual. Receipts gate on the
  // session project's effective config (pending already consumed above).
  if (!(await effectiveContextConfig(deps, rawSession)).enabled) return;
  const cause =
    pending !== undefined && Date.now() - pending.at <= PENDING_CAUSE_TTL_MS
      ? pending.cause
      : "manual";
  const written = await appendReceipt(join(deps.stateDirectory, "context-log"), sessionId, {
    kind: "compact",
    trigger: cause,
    at: new Date().toISOString(),
    // `summarized` on a TTL-matched Brain dispatch is the dispatch estimate
    // captured on `pendingCauses` at dispatch time (immune to post-await
    // `triggerState.fired` updates), not the post-cut surface total in
    // `lastEstimate`: hydration seeds `fired` from this field.
    summarized:
      cause === "manual"
        ? Math.max(0, session.lastEstimate ?? 0)
        : Math.max(0, pending?.estimate ?? session.lastEstimate ?? 0),
    engine,
    summaryTokens: null,
  });
  if (!written.ok) reportReceiptFailureOnce(runtime, deps, sessionId, "compact");
}

export function reportEventStreamFailure(runtime: DshRuntime, deps: EventsDeps): void {
  reportReceiptFailureOnce(runtime, deps, null, "event-stream");
}

// Effective context-management block for this session: the session
// project's override merged over the profile block, or the profile block
// when no resolver is wired (tests, pre-override callers) or the session
// carries no cwd. Never rejects: IO failures fall back to the profile.
async function effectiveContextConfig(
  deps: EventsDeps,
  rawSession: unknown,
): Promise<ContextManagementConfig> {
  if (deps.resolveConfig === undefined) return deps.config;
  const cwd = readSessionCwd(rawSession);
  if (cwd === null) return deps.config;
  try {
    return await deps.resolveConfig(cwd);
  } catch {
    return deps.config;
  }
}

function readSessionCwd(session: unknown): string | null {
  if (typeof session !== "object" || session === null) return null;
  const header = (session as Record<string, unknown>).header;
  if (typeof header !== "object" || header === null) return null;
  const cwd = (header as Record<string, unknown>).cwd;
  return typeof cwd === "string" ? cwd : null;
}

// Generic pre-dispatch compactable-span estimate for task-complete: tokens
// outside `tailReserveTokens` in the host meter's node suffix, conservatively
// excluding the leading surface node (the non-rewritable system prompt head).
// Uses only host `tokenMeter.measure` node pricing, never backend config or
// compiler internals; falls back to `estimate - tailReserveTokens` when node
// pricing is absent or malformed.
function estimateTaskCompleteSpanTokens(
  estimate: number,
  nodes: readonly { readonly tokens?: unknown }[] | undefined,
  tailReserveTokens: number,
): number {
  const fallback = Math.max(0, estimate - tailReserveTokens);
  if (!Array.isArray(nodes) || nodes.length === 0) return fallback;
  const priced: number[] = [];
  for (const node of nodes) {
    const tokens = node?.tokens;
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return fallback;
    priced.push(tokens);
  }
  let kept = 0;
  let keepFromIdx = priced.length;
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    const tokens = priced[index] as number;
    if (kept + tokens > tailReserveTokens) break;
    kept += tokens;
    keepFromIdx = index;
  }
  let span = 0;
  for (let index = 1; index < keepFromIdx; index += 1) {
    span += priced[index] as number;
  }
  return span;
}
