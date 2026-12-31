import { join } from "node:path";
import {
  type BrainUpdateActivityState,
  EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
} from "@jwitmann/vcc-brain-core/brain-updates";
import type { AnchorRecord } from "@jwitmann/vcc-brain-core/context/anchor";
import type {
  CacheBaseline,
  CacheBaselineMessage,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import { failureBackoffGet } from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  type ContextEstimator,
  EMPTY_ESTIMATOR,
  type StepTokenCounts,
} from "@jwitmann/vcc-brain-core/context/tokens";
import {
  dedupDeltaTokens,
  EMPTY_TRIGGER_STATE,
  type TriggerKind,
  type TriggerState,
} from "@jwitmann/vcc-brain-core/context/triggers";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { ContextManagementConfig } from "./context-config.ts";

// Per-session runtime state for context management. Kept in memory: dedup and
// the provider anchor are heuristics, so losing them on restart is safe (the
// receipts and omission store on disk remain the audit trail).

export type SessionRuntime = {
  estimator: ContextEstimator;
  triggerState: TriggerState;
  // Declared context window of the session's model; null when unknown, which
  // disables ratio evaluation for that session.
  windowTokens: number | null;
  // Model the cached window belongs to; a switch re-resolves from scratch.
  windowModel: string | null;
  // Consecutive catalog lookup failures for the current model; retries stop
  // after MAX_WINDOW_LOOKUP_ATTEMPTS so an unlisted model does not pay a
  // catalog fetch on every request.
  windowFailures: number;
  // Most recent context-hook calibrated pre-trim estimate. Written by the
  // context hook; read by the completion trigger, failure backoff, and
  // non-manual compact receipts.
  lastEstimate: number | null;
  // Local token count of the last context-hook outbound request (after any
  // trim replacements). Paired with step provider totals to calibrate the
  // ratio estimator; null until a context hook pass runs (stays null in
  // refresh-only mode so scale stays 1 without an extra tokenizer pass).
  lastOutboundLocalTokens: number | null;
  // Latest finished step's provider token counts, for cache-coldness checks.
  // Written by the step-ended handler; read by preamble refresh.
  lastStepTokens: StepTokenCounts | null;
  // Last host-reported failed compaction for this session, with the estimate
  // known at that time. A failure proves the estimate uncompactable right
  // now; both requesters hold off until the cooldown passes and real growth
  // resumes. Cleared when a compaction attempt runs or succeeds.
  lastCompactionFailure: { at: number; estimate: number } | null;
  // Canonical preamble fingerprint from the last render or check; null until
  // the first touch seeds the baseline (a fresh process always renders
  // fresh, so the baseline needs no refresh).
  preambleFingerprint: string | null;
  // Set by the compaction hook: the next preamble check refreshes on a
  // fingerprint move without the cold-cache and estimate-floor gates,
  // since compaction already flushed the cache.
  preambleRefreshPending: boolean;
  // Brain-update activity for this session. The fingerprint baseline is
  // independent from preamble refresh: refresh consumes its own fingerprint
  // move under cache gates, while the reminder consumes moves after a
  // completed-call threshold with no re-arm.
  brainUpdateActivity: BrainUpdateActivityState;
  // In-memory per-process full-sweep throttle stamp; backfilled to null on reload.
  lastOmissionFullSweepAt: number | null;
  // Outbound request baseline captured at `context` hook exit (pre host
  // normalization), consumed once by the next `session.step.ended` on the
  // completion-trigger stream. Log-only `cache-step` telemetry state; never
  // read by trigger or estimator logic.
  cacheStepContext: PendingCacheStepContext | null;
  // Last recorded `cache-step` baseline and durable seq for prefix/time-gap
  // comparison and event-stream replay deduplication.
  lastCacheStepBaseline: CacheBaseline | null;
  lastCacheStepSeq: number | null;
  // Once-per-session failure notice budget for `cache-step` log writes, kept
  // separate from `reportedReceiptFailures` (trim/compact/refusal notices).
  cacheStepFailureReported: boolean;
};

export type ContextRuntime = {
  readonly sessions: Map<string, SessionRuntime>;
  // In-memory per-process cross-session sweep throttle stamp; backfilled to null on reload.
  lastGlobalOmissionSweepAt: number | null;
  // Sessions that already logged a refusal; the Brain gate records one
  // refusal receipt per session, never one per request.
  readonly refusals: Set<string>;
  // Sessions whose receipt-write failure was already surfaced; one notice
  // per session, never one per over-threshold request.
  readonly reportedReceiptFailures: Set<string>;
  // Sessions whose trigger state was already seeded from disk. Tracked
  // separately from sessions: paths that only need the session entry (step
  // anchoring, compaction shaping) must not mark it hydrated.
  readonly hydrated: Set<string>;
  // Compaction causes recorded by our own requesters, consumed once by the
  // compaction hook for the receipt label. Entries carry the request time so
  // a requested-but-never-executed compaction expires instead of mislabeling
  // a much later host-initiated compaction. A host-initiated compaction finds
  // no entry and is labeled manual.
  readonly pendingCauses: Map<string, PendingCause>;
  // Staged task anchors, keyed by session. The task owner (plan command or
  // equivalent) stages orientation state; the compaction hook consumes the
  // entry exactly once into the anchor record on disk. A compaction with no
  // staged entry writes nothing and behaves exactly as before.
  readonly pendingAnchors: Map<string, PendingAnchor>;
};

export type PendingAnchor = Omit<AnchorRecord, "version" | "session_id" | "written_at">;

export type PendingCause = {
  readonly cause: TriggerKind;
  readonly at: number;
};

export type PendingCacheStepContext = {
  readonly model: { readonly id: string; readonly providerID: string };
  readonly modelKey: string | null;
  readonly toolsSignature: string | null;
  readonly messages: readonly CacheBaselineMessage[];
};

export type ReceiptFailureKind = "trim" | "compact" | "refusal" | "event-stream" | "cache-step";
// A requested-but-never-executed compaction must not label a far-future
// host-initiated compaction with its stale trigger. Ten minutes is generous:
// post-run compactions execute within seconds or not at all.
export const PENDING_CAUSE_TTL_MS = 10 * 60 * 1000;

// Shared wiring for the context-management hooks: the config, the state
// root, the compaction requester, and the Brain gate. The compaction hook
// extends this with its Brain path list.
export type ContextManagementDeps = {
  readonly config: ContextManagementConfig;
  // ~/.vcc-brain/state (legacy ~/.operator/state also checked); the adapter computes it from the user home.
  readonly stateDirectory: string;
  readonly requestCompaction: (sessionID: string, cause: TriggerKind) => boolean;
  // Brain availability per session, tracked by setup from preamble loads.
  // The feature stays off without the Brain.
  readonly isBrainAvailable: (sessionID: string) => boolean;
  // Error channel for failed receipt writes and event-stream death. Receipts
  // are the audit trail: a write failure is surfaced once per session, never
  // retried on the hot path, and reductions continue unaudited rather than
  // failing the request. Stream death is process-scoped and sessionless.
  readonly reportReceiptFailure: (sessionID: string | null, kind: ReceiptFailureKind) => void;
  // True while the registering setup is still the live generation. Stale
  // setups (teardown/reload without disposal) no-op instead of enforcing
  // with empty dedup state and double-firing triggers.
  readonly isCurrent?: () => boolean;
};

// How long a host-reported failed compaction suppresses new requests
// unconditionally. Past the cooldown, only real growth past the failure
// point re-arms. Ten minutes matches the pending-cause horizon: an attempt
// that never reports back stays single-flight for the same window.
export const FAILED_COMPACTION_COOLDOWN_MS = 10 * 60 * 1000;

// True when a host-reported failed compaction still covers this estimate.
// A fresh failure suppresses unconditionally: the host just proved this
// estimate uncompactable, and re-requesting would add a second driver to
// its retry loop. Past the cooldown, the same growth rule as trigger dedup
// decides.
export function shouldSuppressCompactionRequest(
  session: Pick<SessionRuntime, "lastCompactionFailure">,
  estimatedTokens: number,
  windowTokens: number,
  now: number,
): boolean {
  const failure = session.lastCompactionFailure;
  if (failure === null) {
    return false;
  }
  if (now - failure.at <= FAILED_COMPACTION_COOLDOWN_MS) {
    return true;
  }
  return estimatedTokens - failure.estimate < dedupDeltaTokens(windowTokens);
}

// True once a superseding setup has taken over. Checked at handler entry
// and again after awaits: a reload landing mid-await must not let the old
// generation mutate the shared runtime (a recorded-but-never-dispatched
// trigger would leave a phantom dedup entry with no receipt anywhere).
export function isContextStale(deps: Pick<ContextManagementDeps, "isCurrent">): boolean {
  return deps.isCurrent !== undefined && !deps.isCurrent();
}

export function createContextRuntime(): ContextRuntime {
  return {
    sessions: new Map(),
    lastGlobalOmissionSweepAt: null,
    refusals: new Set(),
    reportedReceiptFailures: new Set(),
    hydrated: new Set(),
    pendingCauses: new Map(),
    pendingAnchors: new Map(),
  };
}

// Process-wide runtime shared across plugin reloads. A fresh runtime per
// setup loses in-memory dedup on every reload; the seeding from disk only
// covers executed compactions, so a requested-but-not-yet-executed
// compaction followed by a reload would fire a second time on the next
// terminal signal. Sharing keeps the fired entries (and the refusal record)
// alive across generations within the process.
//
// The instance lives on globalThis, not module state: the host re-imports
// the bundle when the config changes (observed as a fresh "loading plugin"
// followed by repeat admissions), which resets module-level bindings. A
// superseded generation never touches it — every handler checks staleness
// before reading or writing.
const SHARED_RUNTIME_KEY = "__vccBrainContextRuntime";

function readSharedRuntime(): ContextRuntime | null {
  const existing = (globalThis as Record<string, unknown>)[SHARED_RUNTIME_KEY];
  if (typeof existing !== "object" || existing === null || !("sessions" in existing)) {
    return null;
  }
  return existing as ContextRuntime;
}

export function sharedContextRuntime(): ContextRuntime {
  const existing = readSharedRuntime();
  if (existing !== null) {
    const legacy = existing as unknown as { lastGlobalOmissionSweepAt?: number | null };
    if (legacy.lastGlobalOmissionSweepAt === undefined) {
      existing.lastGlobalOmissionSweepAt = null;
    }
    return existing;
  }
  const created = createContextRuntime();
  (globalThis as Record<string, unknown>)[SHARED_RUNTIME_KEY] = created;
  return created;
}

export function sessionRuntime(runtime: ContextRuntime, sessionID: string): SessionRuntime {
  const existing = runtime.sessions.get(sessionID);
  if (existing !== undefined) {
    // Backfill fields added after this session's runtime was created: a
    // pinned globalThis runtime outlives a bundle upgrade.
    const legacy = existing as unknown as {
      lastCompactionFailure?: unknown;
      lastOmissionFullSweepAt?: unknown;
      lastOutboundLocalTokens?: unknown;
      cacheStepContext?: unknown;
      lastCacheStepBaseline?: unknown;
      lastCacheStepSeq?: unknown;
      cacheStepFailureReported?: unknown;
    };
    if (legacy.lastCompactionFailure === undefined) {
      existing.lastCompactionFailure = null;
    }
    if (legacy.lastOmissionFullSweepAt === undefined) {
      existing.lastOmissionFullSweepAt = null;
    }
    if (legacy.lastOutboundLocalTokens === undefined) {
      existing.lastOutboundLocalTokens = null;
    }
    if (legacy.cacheStepContext === undefined) {
      existing.cacheStepContext = null;
    }
    if (legacy.lastCacheStepBaseline === undefined) {
      existing.lastCacheStepBaseline = null;
    }
    if (legacy.lastCacheStepSeq === undefined) {
      existing.lastCacheStepSeq = null;
    }
    if (legacy.cacheStepFailureReported === undefined) {
      existing.cacheStepFailureReported = false;
    }
    return existing;
  }

  const created: SessionRuntime = {
    estimator: EMPTY_ESTIMATOR,
    triggerState: EMPTY_TRIGGER_STATE,
    windowTokens: null,
    windowModel: null,
    windowFailures: 0,
    lastEstimate: null,
    lastOutboundLocalTokens: null,
    lastStepTokens: null,
    lastCompactionFailure: null,
    preambleFingerprint: null,
    preambleRefreshPending: false,
    brainUpdateActivity: EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
    lastOmissionFullSweepAt: null,
    cacheStepContext: null,
    lastCacheStepBaseline: null,
    lastCacheStepSeq: null,
    cacheStepFailureReported: false,
  };
  runtime.sessions.set(sessionID, created);
  return created;
}

// Resolves the session model's declared context window from the catalog,
// caching it on the session keyed by model. Null when unknown, which
// disables ratio evaluation for that session. Failed lookups retry on
// later requests up to a bound, then stay null until the model changes.
export const MAX_WINDOW_LOOKUP_ATTEMPTS = 3;

export async function resolveWindowTokens(
  context: Context,
  session: Pick<SessionRuntime, "windowTokens" | "windowModel" | "windowFailures">,
  model: { readonly id: string; readonly providerID: string },
): Promise<number | null> {
  if (session.windowModel !== model.id) {
    session.windowModel = model.id;
    session.windowTokens = null;
    session.windowFailures = 0;
  }
  if (session.windowTokens !== null || session.windowFailures >= MAX_WINDOW_LOOKUP_ATTEMPTS) {
    return session.windowTokens;
  }

  try {
    const listed = await context.model.list();
    // Model.Ref.id is the full "provider/model" identifier; fall back to
    // rebuilding it when a variant suffix differs from the catalog entry.
    const fallback = `${model.providerID}/${model.id.split("/")[1] ?? model.id}`;
    const info = listed.data.find(entry => entry.id === model.id || entry.id === fallback);
    const limit = info?.limit.context ?? 0;
    if (limit > 0) {
      session.windowTokens = limit;
      session.windowFailures = 0;
    } else {
      session.windowFailures += 1;
    }
  } catch {
    session.windowFailures += 1;
  }

  return session.windowTokens;
}

// Seeds a session's trigger state and refusal record from its receipt log
// the first time this process touches it. Dedup is per session, and sessions
// outlive processes (continued runs); without this a new process would
// refire triggers the previous process already satisfied. Seeding merges:
// live state wins ties, so pre-seeded test state survives. Only a readable
// log marks the session hydrated; a failed read retries on the next touch.
export async function ensureSessionHydrated(
  stateDirectory: string,
  runtime: ContextRuntime,
  sessionID: string,
): Promise<void> {
  if (runtime.hydrated.has(sessionID)) {
    return;
  }

  const receipts = await readReceipts(join(stateDirectory, "context-log"), sessionID);
  if (!receipts.ok) {
    return;
  }

  const session = sessionRuntime(runtime, sessionID);
  const fired: Partial<Record<TriggerKind, number>> = {};
  for (const receipt of receipts.value) {
    if (receipt.kind === "refusal") {
      runtime.refusals.add(sessionID);
    } else if (receipt.kind === "trim") {
      fired[receipt.trigger] = receipt.tokens;
    } else if (receipt.kind === "compact" && receipt.trigger !== "manual") {
      fired[receipt.trigger] = receipt.summarized;
    }
    // Refresh, brain-reminder, and cache-step receipts carry no trigger
    // state and need no seeding.
  }
  session.triggerState = { fired: { ...fired, ...session.triggerState.fired } };
  // A restart mid-cooldown must not re-request: hydrate a persisted failure
  // backoff the previous process recorded. Live state wins ties (a fresher
  // in-memory stamp from this process is never older than the disk one).
  // Only a readable record seeds; a failed read retries on the next touch
  // alongside the receipts above.
  if (session.lastCompactionFailure === null) {
    const backoff = await failureBackoffGet(stateDirectory, sessionID);
    if (backoff.ok && backoff.value !== null) {
      session.lastCompactionFailure = { at: backoff.value.at, estimate: backoff.value.estimate };
    }
  }
  runtime.hydrated.add(sessionID);
}
// Records the Brain-unavailable refusal once per session. The feature stays
// off without the Brain; the receipt is the audit trail. A failed write is
// surfaced once per session through the error channel; reductions continue.
export async function ensureRefusalReceipt(
  stateDirectory: string,
  runtime: ContextRuntime,
  sessionID: string,
  deps: Pick<ContextManagementDeps, "reportReceiptFailure" | "isCurrent">,
): Promise<void> {
  if (runtime.refusals.has(sessionID)) {
    return;
  }
  runtime.refusals.add(sessionID);
  const written = await appendReceipt(join(stateDirectory, "context-log"), sessionID, {
    kind: "refusal",
    at: new Date().toISOString(),
    reason: "brain-unavailable",
  });
  if (!written.ok) {
    reportReceiptFailureOnce(runtime, deps, sessionID, "refusal");
  }
}

// Surfaces a failed receipt write once per session, or a sessionless failure
// (event-stream death) once per process. A stale generation never consumes
// the budget: a reload landing mid-write must not silently burn the live
// generation's single notice. Later failures stay silent; the first notice
// is enough, and the hot path never retries.
export function reportReceiptFailureOnce(
  runtime: ContextRuntime,
  deps: Pick<ContextManagementDeps, "reportReceiptFailure" | "isCurrent">,
  sessionID: string | null,
  kind: ReceiptFailureKind,
): void {
  if (isContextStale(deps)) {
    return;
  }
  const key = sessionID === null ? `null:${kind}` : sessionID;
  if (runtime.reportedReceiptFailures.has(key)) {
    return;
  }
  runtime.reportedReceiptFailures.add(key);
  deps.reportReceiptFailure(sessionID, kind);
}
