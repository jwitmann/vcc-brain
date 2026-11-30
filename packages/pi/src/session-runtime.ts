import {
  EMPTY_BRAIN_UPDATE_ACTIVITY_STATE,
  type BrainUpdateActivityState,
} from "@jwitmann/vcc-brain-core/brain-updates";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import type { TriggerState } from "@jwitmann/vcc-brain-core/context/triggers";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { PiSnapshotSeen } from "./recall-snapshot.ts";

// Single generation-aware owner for all per-session Pi adapter state.
// Every feature handler (trim, triggers, compaction shaping, refresh,
// reminders, snapshot maintenance) reads and writes through one runtime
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
// - `writeQueue` serializes omission-store and snapshot writes per
//   session: concurrent `context` events share one `<session>.json.tmp`
//   path and one content-ID allocator, so unserialized writers can clobber
//   each other's temp files or allocate the same ID twice.
export type PiSessionRuntime = {
  epoch: number;
  readonly brainAvailable: Map<string, boolean>;
  readonly refusals: Set<string>;
  readonly triggerState: Map<string, TriggerState>;
  readonly refreshState: Map<string, PiRefreshSessionState>;
  readonly snapshotSeen: Map<string, PiSnapshotSeen>;
  readonly verbatimSummaries: Map<string, string>;
  readonly writeQueue: Map<string, Promise<void>>;
};

export type PiRefreshSessionState = {
  fingerprint: string | null;
  activity: BrainUpdateActivityState;
  refreshPending: boolean;
};

export function createPiSessionRuntime(): PiSessionRuntime {
  return {
    epoch: 0,
    brainAvailable: new Map<string, boolean>(),
    refusals: new Set<string>(),
    triggerState: new Map<string, TriggerState>(),
    refreshState: new Map<string, PiRefreshSessionState>(),
    snapshotSeen: new Map<string, PiSnapshotSeen>(),
    verbatimSummaries: new Map<string, string>(),
    writeQueue: new Map<string, Promise<void>>(),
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
    runtime.brainAvailable.clear();
    runtime.refusals.clear();
    runtime.triggerState.clear();
    runtime.refreshState.clear();
    runtime.snapshotSeen.clear();
    runtime.verbatimSummaries.clear();
    runtime.writeQueue.clear();
    return;
  }
  runtime.brainAvailable.delete(sessionID);
  runtime.refusals.delete(sessionID);
  runtime.triggerState.delete(sessionID);
  runtime.refreshState.delete(sessionID);
  runtime.snapshotSeen.delete(sessionID);
  runtime.verbatimSummaries.delete(sessionID);
  runtime.writeQueue.delete(sessionID);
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

// Serialize asynchronous store work per session. The queued task always
// runs — even when the previous tail rejected — and the caller observes
// the task's own outcome, while the stored tail never rejects so later
// tasks are unaffected by earlier failures. Queued writes run to
// completion even across shutdown: they are best-effort idempotent store
// writes (the growth guard overwrites stale snapshots on the next live
// event), while the epoch guard above covers the render cache only.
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
