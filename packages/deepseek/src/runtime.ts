import { join } from "node:path";
import {
  type BrainUpdateActivityState,
  EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
} from "@jwitmann/vcc-brain-core/brain-updates";
import {
  FAILURE_BACKOFF_VERSION,
  failureBackoffGet,
  failureBackoffSet,
} from "@jwitmann/vcc-brain-core/context/failure-backoff";
import type {
  CacheBaseline,
  CacheBaselineMessage,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  dedupDeltaTokens,
  EMPTY_TRIGGER_STATE,
  type TriggerKind,
  type TriggerState,
} from "@jwitmann/vcc-brain-core/context/triggers";

// DSH-native per-session runtime. Unlike the opencode port (which anchors a
// hand-rolled token estimator on step events), pressure estimates come from
// the host's `ctx.tokenMeter`: `measure(session).totalTokens` for trigger
// evaluation and `contextPressure().contextWindow` for the model window.
// Only bookkeeping lives here; measurement stays host-owned.

export type SessionRuntime = {
  triggerState: TriggerState;
  // Latest host-measured pressure and the window it was priced against.
  lastEstimate: number | null;
  contextWindow: number | null;
  // Latest provider usage totals observed on assistant/message, for the
  // refresh cold-cache check.
  lastStepCacheRead: number | null;
  // Tool-call pairing: names from tool/call, completion from tool/result.
  // A completed unit is a callId present in both with a non-operator name.
  pendingCallNames: Map<string, string>;
  completedCallIds: Set<string>;
  // Compaction intent stashed by the turn/end observer, consumed once by the
  // enforcers: pressure on agent/pre-step or idle, task-complete only on idle
  // agent/status (compactNow needs an idle agent, so the observer itself
  // must never compact).
  pendingCompaction: {
    readonly cause: TriggerKind;
    readonly estimate: number;
    readonly at: number;
  } | null;
  // Single-flight guard for in-flight compactions (pre-step pressure, idle
  // compactNow, and idle command fallback).
  compactionInFlight: boolean;
  // Single-flight guard for active tool-result pruning passes.
  pruneInFlight: boolean;
  // Pre-pass host estimate of the last well-formed pruning pass; null until one
  // returns a summary and reset to null after a non-error compaction cut.
  lastPruneTokens: number | null;
  // Last pruning fault (in-memory only — never touches compaction failure
  // backoff, which belongs to compaction retries).
  lastPruneFailure: { at: number; estimate: number } | null;
  // In-flight detached `turn/end` trigger evaluation/stash. The idle
  // `agent/status` listener awaits it so it reads the settled stash.
  triggerStashInFlight: Promise<void> | null;
  // Non-null only while Brain's direct idle `compactNow` call is in flight.
  // `handleCompactionEnd` delegates error `compaction/end` backoff to the
  // awaiting caller (which sees the typed error code for busy/cancelled vs
  // real fault) by setting `errorEndSeen` instead of recording backoff.
  compactNowAttempt: { errorEndSeen: boolean } | null;
  // Sticky per-session flag once a VCC compaction backend is identified via
  // its service constructor SETTINGS_NAMESPACE or compaction/summary
  // provider "dsh-compaction-vcc". Stands down `request` pressure stashing.
  vccBackendSeen: boolean;
  // Last host-reported failed compaction, for failure backoff.
  lastCompactionFailure: { at: number; estimate: number } | null;
  // Canonical preamble fingerprint; null until the first render seeds it.
  preambleFingerprint: string | null;
  // Set when compaction lands: the next preamble check refreshes without
  // the cold-cache and estimate-floor gates.
  preambleRefreshPending: boolean;
  // Brain-update activity for this session (fingerprint era + threshold).
  brainUpdateActivity: BrainUpdateActivityState;
  // Provenance of the last compaction summary event (`compaction/summary`
  // carries the provider route and model that wrote it), consumed once by
  // the compaction-end receipt to attribute the engine. Null when no
  // summary has been observed yet this process.
  lastCompactionSource: { readonly provider: string; readonly model: string } | null;
  // Log-only live `cache-step` observation state: latest agent-loop outbound
  // baseline awaiting its `assistant/message`, last recorded step baseline,
  // and last recorded durable `seq` watermark. Never seeds decision state.
  cacheStepContext: PendingCacheStepContext | null;
  lastCacheStepBaseline: CacheBaseline | null;
  lastCacheStepSeq: number | null;
  cacheStepFailureReported: boolean;
};

export type PendingCacheStepContext = {
  readonly modelKey: string | null;
  readonly toolsSignature: string | null;
  readonly messages: readonly CacheBaselineMessage[];
};

export type DshRuntime = {
  readonly sessions: Map<string, SessionRuntime>;
  readonly refusals: Set<string>;
  readonly reportedReceiptFailures: Set<string>;
  readonly hydrated: Set<string>;
  // Compaction causes recorded by our own enforcer, consumed once for the
  // receipt label. Entries expire so a requested-but-never-executed
  // compaction cannot mislabel a far-future host-initiated one.
  readonly pendingCauses: Map<string, PendingCause>;
};

export type PendingCause = {
  readonly cause: TriggerKind;
  // Pre-dispatch estimate captured at dispatch time, so receipts never read
  // mutable `triggerState.fired` after async gaps.
  readonly estimate: number;
  readonly at: number;
};

export type ReceiptFailureKind =
  | "trim"
  | "prune"
  | "compact"
  | "refusal"
  | "refresh"
  | "brain-reminder"
  | "event-stream"
  | "cache-step";

export const PENDING_CAUSE_TTL_MS = 10 * 60 * 1000;
export const FAILED_COMPACTION_COOLDOWN_MS = 10 * 60 * 1000;

export type DshDeps = {
  readonly stateDirectory: string;
  readonly isBrainAvailable: (sessionId: string) => boolean;
  readonly reportReceiptFailure: (sessionId: string | null, kind: ReceiptFailureKind) => void;
  readonly isCurrent?: () => boolean;
};

export function isDshStale(deps: Pick<DshDeps, "isCurrent">): boolean {
  return deps.isCurrent !== undefined && !deps.isCurrent();
}

export function createDshRuntime(): DshRuntime {
  return {
    sessions: new Map(),
    refusals: new Set(),
    reportedReceiptFailures: new Set(),
    hydrated: new Set(),
    pendingCauses: new Map(),
  };
}

const SHARED_RUNTIME_KEY = "__vccBrainDshRuntime";

function readSharedRuntime(): DshRuntime | null {
  const existing = (globalThis as Record<string, unknown>)[SHARED_RUNTIME_KEY];
  if (typeof existing !== "object" || existing === null) return null;
  const record = existing as Record<string, unknown>;
  // Cross-version guard: a stale global from an older bundle shape is
  // discarded instead of adopted. All five collections are required.
  if (
    !(record.sessions instanceof Map)
    || !(record.refusals instanceof Set)
    || !(record.reportedReceiptFailures instanceof Set)
    || !(record.hydrated instanceof Set)
    || !(record.pendingCauses instanceof Map)
  ) {
    return null;
  }
  return existing as DshRuntime;
}

export function sharedDshRuntime(): DshRuntime {
  const existing = readSharedRuntime();
  if (existing !== null) return existing;
  const created = createDshRuntime();
  (globalThis as Record<string, unknown>)[SHARED_RUNTIME_KEY] = created;
  return created;
}

export function sessionRuntime(runtime: DshRuntime, sessionId: string): SessionRuntime {
  const existing = runtime.sessions.get(sessionId);
  if (existing !== undefined) {
    const legacy = existing as unknown as {
      lastCompactionFailure?: unknown;
      lastCompactionSource?: unknown;
      triggerStashInFlight?: unknown;
      compactNowAttempt?: unknown;
      vccBackendSeen?: unknown;
      pruneInFlight?: unknown;
      lastPruneTokens?: unknown;
      lastPruneFailure?: unknown;
      cacheStepContext?: unknown;
      lastCacheStepBaseline?: unknown;
      lastCacheStepSeq?: unknown;
      cacheStepFailureReported?: unknown;
    };
    if (legacy.pruneInFlight === undefined) existing.pruneInFlight = false;
    if (legacy.lastPruneTokens === undefined) existing.lastPruneTokens = null;
    if (legacy.lastPruneFailure === undefined) existing.lastPruneFailure = null;
    if (legacy.lastCompactionFailure === undefined) existing.lastCompactionFailure = null;
    if (legacy.lastCompactionSource === undefined) existing.lastCompactionSource = null;
    if (legacy.triggerStashInFlight === undefined) existing.triggerStashInFlight = null;
    if (legacy.compactNowAttempt === undefined) existing.compactNowAttempt = null;
    if (legacy.vccBackendSeen === undefined) existing.vccBackendSeen = false;
    if (legacy.cacheStepContext === undefined) existing.cacheStepContext = null;
    if (legacy.lastCacheStepBaseline === undefined) existing.lastCacheStepBaseline = null;
    if (legacy.lastCacheStepSeq === undefined) existing.lastCacheStepSeq = null;
    if (legacy.cacheStepFailureReported === undefined) existing.cacheStepFailureReported = false;
    return existing;
  }
  const created: SessionRuntime = {
    triggerState: EMPTY_TRIGGER_STATE,
    lastEstimate: null,
    contextWindow: null,
    lastStepCacheRead: null,
    pendingCallNames: new Map(),
    completedCallIds: new Set(),
    pendingCompaction: null,
    compactionInFlight: false,
    pruneInFlight: false,
    lastPruneTokens: null,
    lastPruneFailure: null,
    triggerStashInFlight: null,
    compactNowAttempt: null,
    vccBackendSeen: false,
    lastCompactionFailure: null,
    preambleFingerprint: null,
    preambleRefreshPending: false,
    brainUpdateActivity: EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
    lastCompactionSource: null,
    cacheStepContext: null,
    lastCacheStepBaseline: null,
    lastCacheStepSeq: null,
    cacheStepFailureReported: false,
  };
  runtime.sessions.set(sessionId, created);
  return created;
}

// Counts completed tool work for this session: callIds with both a recorded
// call and a recorded result, excluding VCC Brain's own namespace. Error
// results count: a failure can still produce a durable lesson.
export function countSessionCompletedCalls(
  session: Pick<SessionRuntime, "pendingCallNames" | "completedCallIds">,
): number {
  let count = 0;
  for (const callId of session.completedCallIds) {
    const name = session.pendingCallNames.get(callId);
    if (name !== undefined && !isVccBrainTool(name)) count += 1;
  }
  return count;
}

function isVccBrainTool(name: string): boolean {
  // Bare "operator" is the host's own tool and is never renamed. The
  // `vcc-brain-` prefix is this plugin's tool family; `operator-` is its
  // pre-rename shape, still present in older sessions.
  return name === "operator" || name.startsWith("operator-") || name.startsWith("vcc-brain-");
}

// Failure backoff: a fresh failure suppresses unconditionally; past the
// cooldown only real growth past the failure point re-arms.
export function shouldSuppressCompactionRequest(
  session: Pick<SessionRuntime, "lastCompactionFailure">,
  estimatedTokens: number,
  windowTokens: number,
  now: number,
): boolean {
  const failure = session.lastCompactionFailure;
  if (failure === null) return false;
  if (now - failure.at <= FAILED_COMPACTION_COOLDOWN_MS) return true;
  return estimatedTokens - failure.estimate < dedupDeltaTokens(windowTokens);
}

export async function ensureSessionHydrated(
  stateDirectory: string,
  runtime: DshRuntime,
  sessionId: string,
): Promise<void> {
  if (runtime.hydrated.has(sessionId)) return;
  const receipts = await readReceipts(join(stateDirectory, "context-log"), sessionId);
  if (!receipts.ok) return;
  const session = sessionRuntime(runtime, sessionId);
  const fired: Partial<Record<TriggerKind, number>> = {};
  // "prune" receipts record tool-result pruning only; they and "refresh",
  // "brain-reminder", and "cache-step" never seed compaction trigger `fired`
  // markers.
  for (const receipt of receipts.value) {
    if (receipt.kind === "refusal") {
      runtime.refusals.add(sessionId);
    } else if (receipt.kind === "trim") {
      fired[receipt.trigger] = receipt.tokens;
    } else if (receipt.kind === "compact" && receipt.trigger !== "manual") {
      fired[receipt.trigger] = receipt.summarized;
    }
  }
  session.triggerState = { fired: { ...fired, ...session.triggerState.fired } };
  // A restart mid-cooldown must not re-request: hydrate a persisted
  // failure backoff the previous process recorded. Live state wins ties.
  // Only a readable record seeds; a failed read retries on the next touch
  // alongside the receipts above.
  if (session.lastCompactionFailure === null) {
    const backoff = await failureBackoffGet(stateDirectory, sessionId);
    if (backoff.ok && backoff.value !== null) {
      session.lastCompactionFailure = { at: backoff.value.at, estimate: backoff.value.estimate };
    }
  }
  runtime.hydrated.add(sessionId);
}

export async function ensureRefusalReceipt(
  stateDirectory: string,
  runtime: DshRuntime,
  sessionId: string,
  deps: Pick<DshDeps, "reportReceiptFailure" | "isCurrent">,
): Promise<void> {
  if (runtime.refusals.has(sessionId)) return;
  runtime.refusals.add(sessionId);
  const written = await appendReceipt(join(stateDirectory, "context-log"), sessionId, {
    kind: "refusal",
    at: new Date().toISOString(),
    reason: "brain-unavailable",
  });
  if (!written.ok) reportReceiptFailureOnce(runtime, deps, sessionId, "refusal");
}

// Records a host-reported failed compaction in memory and on disk. The
// disk record is what keeps a restart mid-cooldown from re-requesting and
// rejoining the host's retry loop. Best-effort: a failed write resolves
// through the receipt channel, the in-memory stamp still covers this
// process. The in-memory mutation lands after the await behind a staleness
// re-check, so a reload inside the write window leaves no phantom stamp on
// the live generation's runtime. Call sites share it (command failure,
// enforcement/compactNow fault throw, compaction-end error on non-compactNow
// attempts); live state wins ties with hydration.
export async function persistCompactionFailure(
  stateDirectory: string,
  runtime: DshRuntime,
  deps: Pick<DshDeps, "reportReceiptFailure" | "isCurrent">,
  sessionId: string,
  at: number,
  estimate: number,
): Promise<void> {
  const written = await failureBackoffSet(stateDirectory, {
    version: FAILURE_BACKOFF_VERSION,
    session_id: sessionId,
    at,
    estimate,
  });
  if (isDshStale(deps)) return;
  sessionRuntime(runtime, sessionId).lastCompactionFailure = { at, estimate };
  if (!written.ok) reportReceiptFailureOnce(runtime, deps, sessionId, "compact");
}

export function reportReceiptFailureOnce(
  runtime: DshRuntime,
  deps: Pick<DshDeps, "reportReceiptFailure" | "isCurrent">,
  sessionId: string | null,
  kind: ReceiptFailureKind,
): void {
  if (isDshStale(deps)) return;
  const key = sessionId === null ? `null:${kind}` : sessionId;
  if (runtime.reportedReceiptFailures.has(key)) return;
  runtime.reportedReceiptFailures.add(key);
  deps.reportReceiptFailure(sessionId, kind);
}
