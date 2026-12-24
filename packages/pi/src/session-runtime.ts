import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type BrainUpdateActivityState,
  EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
} from "@jwitmann/vcc-brain-core/brain-updates";
import type {
  CacheBaseline,
  CacheBaselineMessage,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  FAILURE_BACKOFF_VERSION,
  failureBackoffClear,
  failureBackoffGet,
  failureBackoffSet,
} from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  dedupDeltaTokens,
  EMPTY_TRIGGER_STATE,
  type TriggerKind,
  type TriggerState,
} from "@jwitmann/vcc-brain-core/context/triggers";

// Single generation-aware owner for all per-session Pi adapter state.
// Every feature handler (trim, triggers, compaction shaping, refresh, and
// reminders) reads and writes through one runtime
// instance created per extension factory, instead of through independent
// module-local maps that can disagree about lifecycle.
//
// - `epoch` invalidates in-flight asynchronous work: session shutdown
//   bumps it, and continuations commit cached renders only when their
//   captured epoch is still current. A slow render from a replaced session
//   can therefore never overwrite the replacement session's preamble.
//   The epoch is factory-global, not per session: the preamble cache it
//   guards is itself factory-global, so a shutdown invalidates every
//   in-flight render. Over-invalidation across hypothetical concurrent
//   sessions fails safe toward unmodified messages with a next-event retry.
// - `brainAvailable` records, per session, whether the canonical preamble
//   render for that session was both loaded AND initialized. Every
//   context-management surface fails closed on it; the Brain prerequisite
//   (docs/dev/decisions.md) forbids lossy compaction without durable
//   knowledge to land in first.
// - `refusals` records which sessions already received their one
//   `brain-unavailable` refusal receipt, so a Brain-less session stays
//   quiet after a single auditable line instead of receipt-spamming.
// - `writeQueue` serializes omission-store writes per session: concurrent
//   `context` events share one content-ID allocator, so unserialized writers
//   can allocate the same ID twice.
export type PiSessionRuntime = {
  epoch: number;
  // Which session the cached preamble was rendered for. The preamble cache
  // itself is factory-global (single active session); this tag lets a new
  // session evict a warm cache instead of inheriting another session's
  // preamble and Brain mark.
  preambleSessionID: string | null;
  readonly brainAvailable: Map<string, boolean>;
  readonly refusals: Set<string>;
  readonly triggerState: Map<string, TriggerState>;
  readonly refreshState: Map<string, PiRefreshSessionState>;
  // Log-only live `cache-step` observation state per session. Never seeds
  // decision state and is released on session shutdown.
  readonly cacheStepState: Map<string, PiCacheStepSessionState>;
  // Host-runner capability latch: set true once `context_with_system` fires.
  // Two-phase `emitContext` hosts (Pi 1.10+) strip `role: "system"` from `context`
  // and dispatch `context_with_system` right after; once observed, `context`-exit
  // capture defers to `context_with_system` so baselines include system/tool
  // state and never tokenize twice per step. Kept across per-session and full
  // resets because the extension runner is unchanged within one extension instance.
  contextWithSystemSeen: boolean;
  // Memoized pi-tuck presence from runtime artifacts (null until resolved).
  // Process-level: kept on per-session reset, reset to null on full reset.
  piTuckPresent: boolean | null;
  // Brain-initiated ctx.compact requests awaiting their session_compact event.
  readonly pendingCompactionRequests: Map<
    string,
    {
      readonly cause: TriggerKind;
      readonly estimate: number;
      readonly shapedInstructions: boolean;
      readonly at: number;
    }
  >;
  // Successful compaction completion timestamps per session (idle dedup guard).
  readonly lastCompactionAtBySession: Map<string, number>;
  // agent_end timestamps per session, paired with runEndedAt guard in triggers.
  readonly runEndedAtBySession: Map<string, number>;
  readonly writeQueue: Map<string, Promise<void>>;
  readonly hydrated: Set<string>;
  readonly lastCompactionFailure: Map<string, { readonly at: number; readonly estimate: number }>;
  // Per-session full retention sweep stamps; factory-owned, cleared on shutdown.
  readonly lastOmissionFullSweepAt: Map<string, number>;
  // Sessions whose stored omissions still lack a landed trim receipt; a later
  // pass must land the receipt before applying notices again.
  readonly unreceiptedTrim: Set<string>;
};

export const PI_FAILED_COMPACTION_COOLDOWN_MS = 10 * 60 * 1000;

export type PiRefreshSessionState = {
  fingerprint: string | null;
  activity: BrainUpdateActivityState;
  refreshPending: boolean;
};

export type PiCacheStepPendingContext = {
  readonly modelKey: string | null;
  readonly toolsSignature: string | null;
  readonly messages: readonly CacheBaselineMessage[];
};

export type PiCacheStepSessionState = {
  pending: PiCacheStepPendingContext | null;
  lastBaseline: CacheBaseline | null;
};

export function createPiSessionRuntime(): PiSessionRuntime {
  return {
    epoch: 0,
    preambleSessionID: null,
    brainAvailable: new Map<string, boolean>(),
    refusals: new Set<string>(),
    triggerState: new Map<string, TriggerState>(),
    refreshState: new Map<string, PiRefreshSessionState>(),
    cacheStepState: new Map<string, PiCacheStepSessionState>(),
    contextWithSystemSeen: false,
    piTuckPresent: null,
    pendingCompactionRequests: new Map(),
    lastCompactionAtBySession: new Map<string, number>(),
    runEndedAtBySession: new Map<string, number>(),
    writeQueue: new Map<string, Promise<void>>(),
    hydrated: new Set<string>(),
    lastCompactionFailure: new Map<string, { readonly at: number; readonly estimate: number }>(),
    lastOmissionFullSweepAt: new Map<string, number>(),
    unreceiptedTrim: new Set<string>(),
  };
}

// Release one session's state, or all state when the session is unknown,
// and invalidate any asynchronous work started before this call. Shutdown
// is the only caller: a replaced session must never inherit guards,
// dedup markers, or pending attributions, and its still-flying renders
// must not commit afterwards.
export function resetPiSessionRuntime(
  runtime: PiSessionRuntime,
  sessionID: string | null | undefined,
): void {
  runtime.epoch += 1;
  if (sessionID === undefined || sessionID === null) {
    runtime.preambleSessionID = null;
    runtime.brainAvailable.clear();
    runtime.refusals.clear();
    runtime.triggerState.clear();
    runtime.refreshState.clear();
    runtime.cacheStepState.clear();
    runtime.piTuckPresent = null;
    runtime.pendingCompactionRequests.clear();
    runtime.lastCompactionAtBySession.clear();
    runtime.runEndedAtBySession.clear();
    runtime.writeQueue.clear();
    runtime.hydrated.clear();
    runtime.lastCompactionFailure.clear();
    runtime.lastOmissionFullSweepAt.clear();
    runtime.unreceiptedTrim.clear();
    return;
  }
  runtime.brainAvailable.delete(sessionID);
  runtime.refusals.delete(sessionID);
  runtime.triggerState.delete(sessionID);
  runtime.refreshState.delete(sessionID);
  runtime.cacheStepState.delete(sessionID);
  runtime.pendingCompactionRequests.delete(sessionID);
  runtime.lastCompactionAtBySession.delete(sessionID);
  runtime.runEndedAtBySession.delete(sessionID);
  runtime.writeQueue.delete(sessionID);
  runtime.hydrated.delete(sessionID);
  runtime.lastCompactionFailure.delete(sessionID);
  runtime.lastOmissionFullSweepAt.delete(sessionID);
  runtime.unreceiptedTrim.delete(sessionID);
  if (runtime.preambleSessionID === sessionID) {
    runtime.preambleSessionID = null;
  }
}

export function piSessionRefreshState(
  runtime: PiSessionRuntime,
  sessionID: string,
): PiRefreshSessionState {
  const existing = runtime.refreshState.get(sessionID);
  if (existing !== undefined) return existing;
  const fresh: PiRefreshSessionState = {
    fingerprint: null,
    activity: { ...EMPTY_BRAIN_UPDATE_ACTIVITY_STATE },
    refreshPending: false,
  };
  runtime.refreshState.set(sessionID, fresh);
  return fresh;
}

export function piSessionCacheStepState(
  runtime: PiSessionRuntime,
  sessionID: string,
): PiCacheStepSessionState {
  const existing = runtime.cacheStepState.get(sessionID);
  if (existing !== undefined) return existing;
  const fresh: PiCacheStepSessionState = { pending: null, lastBaseline: null };
  runtime.cacheStepState.set(sessionID, fresh);
  return fresh;
}

export function setPiBrainAvailable(
  runtime: PiSessionRuntime,
  sessionID: string,
  available: boolean,
): void {
  runtime.brainAvailable.set(sessionID, available);
}

export function isPiBrainAvailable(runtime: PiSessionRuntime, sessionID: string): boolean {
  return runtime.brainAvailable.get(sessionID) === true;
}

// Best-effort session ID read: Pi's session manager throws when there is
// no live session, and feature handlers fail closed without one.
export function piSessionID(context: Pick<ExtensionContext, "sessionManager">): string | null {
  try {
    return context.sessionManager.getSessionId();
  } catch {
    return null;
  }
}

export function piSessionDir(context: Pick<ExtensionContext, "sessionManager">): string | null {
  try {
    return context.sessionManager.getSessionDir();
  } catch {
    return null;
  }
}

// Records the Brain-unavailable refusal once per session. Context
// management stays off without the Brain; the receipt is the audit trail.
// A failed write is silent best-effort: reductions continue either way,
// and the in-memory mark prevents retry spam.
export async function ensurePiBrainRefusal(
  runtime: PiSessionRuntime,
  receiptRoot: string,
  sessionID: string,
): Promise<void> {
  if (runtime.refusals.has(sessionID)) {
    return;
  }
  runtime.refusals.add(sessionID);
  // Silent best-effort: trigger and compaction handlers await this with no
  // surrounding try, so a failing receipt write must never reject outward.
  try {
    await appendReceipt(receiptRoot, sessionID, {
      kind: "refusal",
      at: new Date().toISOString(),
      reason: "brain-unavailable",
    });
  } catch {
    // The in-memory mark above already prevents retry spam.
  }
}

// Seeds a session's trigger state, refusal record, and compaction-failure
// backoff from its receipt log the first time this process touches it.
// Sessions outlive processes (continued runs); without this a new process
// would refire triggers the previous process already satisfied. Seeding
// merges: live state wins ties, so pre-seeded test state survives. Only a
// readable log marks the session hydrated; a failed read retries on the
// next touch. Mirrors `ensureSessionHydrated` in
// packages/opencode-v2/src/runtime.ts.
export async function ensurePiSessionHydrated(
  runtime: PiSessionRuntime,
  receiptRoot: string,
  backoffRoot: string,
  sessionID: string,
): Promise<void> {
  if (runtime.hydrated.has(sessionID)) {
    return;
  }
  const receipts = await readReceipts(receiptRoot, sessionID);
  if (!receipts.ok) {
    return;
  }
  const fired: Partial<Record<TriggerKind, number>> = {};
  for (const receipt of receipts.value) {
    if (receipt.kind === "refusal") {
      runtime.refusals.add(sessionID);
    } else if (receipt.kind === "trim") {
      // `tokens` is always the pre-trim estimate, so trim receipts replay
      // unconditionally as fired markers (supersedes the tokens !== removed
      // heuristic; rationale in docs/dev/decisions.md 2026-12-23 entry).
      fired[receipt.trigger] = receipt.tokens;
    } else if (receipt.kind === "compact" && receipt.trigger !== "manual") {
      fired[receipt.trigger] = receipt.summarized;
    }
    // Refresh, brain-reminder, and cache-step receipts carry no trigger
    // state and need no seeding.
  }
  const previous = runtime.triggerState.get(sessionID) ?? EMPTY_TRIGGER_STATE;
  runtime.triggerState.set(sessionID, { fired: { ...fired, ...previous.fired } });
  // A restart mid-cooldown must not re-request: hydrate a persisted failure
  // backoff the previous process recorded. Live state wins ties; only a
  // readable record seeds, and a failed read retries alongside the receipts.
  if (!runtime.lastCompactionFailure.has(sessionID)) {
    const backoff = await failureBackoffGet(backoffRoot, sessionID);
    if (backoff.ok && backoff.value !== null) {
      runtime.lastCompactionFailure.set(sessionID, {
        at: backoff.value.at,
        estimate: backoff.value.estimate,
      });
    }
  }
  runtime.hydrated.add(sessionID);
}

// True when a host-reported failed compaction still covers this estimate.
// A fresh failure suppresses unconditionally: the host just proved this
// estimate uncompactable, and re-requesting would add a second driver to
// its retry loop. Past the cooldown, the same growth rule as trigger
// dedup decides. Mirrors `shouldSuppressCompactionRequest` in
// packages/opencode-v2/src/runtime.ts.
export function piShouldSuppressCompactionRequest(
  runtime: PiSessionRuntime,
  sessionID: string,
  estimatedTokens: number,
  windowTokens: number,
  now: number,
): boolean {
  const failure = runtime.lastCompactionFailure.get(sessionID);
  if (failure === undefined) {
    return false;
  }
  if (now - failure.at <= PI_FAILED_COMPACTION_COOLDOWN_MS) {
    return true;
  }
  return estimatedTokens - failure.estimate < dedupDeltaTokens(windowTokens);
}

// Records a host-reported compaction failure for the backoff above.
// Best-effort: a failed disk write still leaves the in-memory stamp for
// this process; the next successful compaction clears both.
export async function recordPiCompactionFailure(
  runtime: PiSessionRuntime,
  backoffRoot: string,
  sessionID: string,
  estimate: number,
): Promise<void> {
  const at = Date.now();
  runtime.lastCompactionFailure.set(sessionID, { at, estimate });
  await failureBackoffSet(backoffRoot, {
    version: FAILURE_BACKOFF_VERSION,
    session_id: sessionID,
    at,
    estimate,
  });
}

// Clears a recorded compaction failure after the host compacts (any
// engine): the estimate the failure proved uncompactable no longer
// describes the session. Best-effort like the rest.
export async function clearPiCompactionFailure(
  runtime: PiSessionRuntime,
  backoffRoot: string,
  sessionID: string,
): Promise<void> {
  runtime.lastCompactionFailure.delete(sessionID);
  await failureBackoffClear(backoffRoot, sessionID);
}

// Serialize asynchronous store work per session. The queued task always
// runs — even when the previous tail rejected — and the caller observes
// the task's own outcome, while the stored tail never rejects so later
// tasks are unaffected by earlier failures. Queued writes run to
// completion even across shutdown: they are best-effort idempotent store
// writes, while the epoch guard above covers the render cache only.
export function runPiSessionSerialized<T>(
  runtime: PiSessionRuntime,
  sessionID: string,
  task: () => Promise<T>,
): Promise<T> {
  const tail = runtime.writeQueue.get(sessionID) ?? Promise.resolve();
  const next = tail.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  runtime.writeQueue.set(sessionID, settled);
  void settled.then(() => {
    if (runtime.writeQueue.get(sessionID) === settled) {
      runtime.writeQueue.delete(sessionID);
    }
  });
  return next;
}
