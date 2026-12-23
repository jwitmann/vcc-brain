import { appendReceipt, type TrimReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  DEFAULT_GLOBAL_OMISSION_MAX_BYTES,
  GLOBAL_OMISSION_SWEEP_INTERVAL_MS,
  OMISSION_FULL_SWEEP_INTERVAL_MS,
  type RetentionPolicy,
  pruneOmissions,
  shouldRunOmissionSweep,
  storeOmissions,
  sweepInactiveOmissions,
} from "@jwitmann/vcc-brain-core/context/store";
import { evaluateTrigger, exceedsThresholds } from "@jwitmann/vcc-brain-core/context/triggers";
import { planTrimBatched, type TrimPlan } from "@jwitmann/vcc-brain-core/context/trim";
import {
  estimateContextTokens,
  type RequestMessage,
} from "@jwitmann/vcc-brain-core/context/tokens";
import type { Context } from "@opencode/plugin/promise/plugin";
import { join } from "node:path";

import { toRetentionPolicy, toTriggerConfig } from "./context-config.ts";
import { rememberSnapshot } from "./compaction-snapshot.ts";
import {
  ensureRefusalReceipt,
  ensureSessionHydrated,
  isContextStale,
  reportReceiptFailureOnce,
  resolveWindowTokens,
  sessionRuntime,
  shouldSuppressCompactionRequest,
  type ContextManagementDeps,
  type ContextRuntime,
  type SessionRuntime,
} from "./runtime.ts";

// Registers the session "context" hook: estimate the request, evaluate the
// ratio and hard-cap triggers, apply the trim plan as transient part
// replacements, write the receipt, and request compaction when the estimate
// is still over threshold after trimming. All logic lives in core; this
// module only wires host inputs to core functions.

export function registerContextHook(
  context: Context,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): void {
  context.session.hook("context", async event => {
    if (isContextStale(deps)) {
      return;
    }
    const sessionID = event.sessionID;
    const config = deps.config;

    await ensureSessionHydrated(deps.stateDirectory, runtime, sessionID);
    if (!deps.isBrainAvailable(sessionID)) {
      await ensureRefusalReceipt(deps.stateDirectory, runtime, sessionID, deps);
      return;
    }
    const session = sessionRuntime(runtime, sessionID);

    // Per-turn snapshot maintenance: the recall/search tools read the
    // last-written snapshot, so every request refreshes it while shaping is
    // active. Runs on the untrimmed messages (trim below replaces content
    // with omission notices) and is growth-guarded, so idle turns cost no
    // I/O. Best-effort: a failed write leaves the previous snapshot in
    // place. Snapshot maintenance follows shaping ownership: an external
    // engine's presence skips it (our recall tools yield, so nothing of
    // ours reads it), while trim and compaction requests below keep
    // running. A reload may have landed during hydration above: re-check
    // before the disk write, and again before touching shared state, so a
    // superseded generation neither regresses the file nor the guard.
    if (isShapingActive(deps)) {
      if (isContextStale(deps)) {
        return;
      }
      const remembered = await rememberSnapshot(
        join(deps.stateDirectory, "context-snapshot"),
        sessionID,
        event.messages as readonly unknown[],
        new Date().toISOString(),
        session.snapshotSeen,
      );
      if (isContextStale(deps)) {
        return;
      }
      session.snapshotSeen = remembered.seen;
    }

    const estimatedTokens = estimateContextTokens(session.estimator, event.messages);
    const windowTokens = await resolveWindowTokens(context, session, event.model);
    session.lastEstimate = estimatedTokens;
    session.lastMessageCount = event.messages.length;

    // Trim applies on every over-threshold request: hook mutations are
    // transient, so each request re-applies the same trim deterministically.
    // Only the receipt and the compaction request are deduplicated.
    if (!exceedsThresholds(estimatedTokens, windowTokens ?? 0, config)) {
      return;
    }

    const trimResult = await trimRequest(sessionID, event.messages, deps, runtime);
    for (const replacement of trimResult.plan.replacements) {
      const message = event.messages[replacement.messageIndex];
      if (message !== undefined) {
        (message.content as unknown[])[replacement.partIndex] = replacement.part;
      }
    }

    // A reload may have landed during the awaits above: re-check before
    // recording dedup state or writing receipts in the shared runtime.
    if (isContextStale(deps)) {
      return;
    }

    const decision = evaluateTrigger(
      session.triggerState,
      "request",
      estimatedTokens,
      windowTokens ?? 0,
      toTriggerConfig(config),
    );
    session.triggerState = decision.state;
    // The request path only produces ratio and hard-cap triggers; the
    // task-complete trigger belongs to the event path.
    if (decision.fire === null || decision.fire === "task-complete") {
      return;
    }
    const fired = decision.fire;

    const receipt: TrimReceipt = {
      kind: "trim",
      trigger: fired,
      at: new Date().toISOString(),
      tokens: estimatedTokens,
      removed: trimResult.removedTokens,
      omissions: trimResult.omissionCount,
    };
    const written = await appendReceipt(
      join(deps.stateDirectory, "context-log"),
      sessionID,
      receipt,
    );
    if (!written.ok) {
      reportReceiptFailureOnce(runtime, deps, sessionID, "trim");
    }

    const estimateAfterTrim = estimatedTokens - trimResult.removedTokens;
    if (!exceedsThresholds(estimateAfterTrim, windowTokens ?? 0, config)) {
      return;
    }
    // Threshold compaction requests flow to the setup-owned forwarder,
    // which drops pressure causes while shaping stands down (the owning
    // engine schedules those) and always forwards task-complete relief.
    if (shouldSuppressCompactionRequest(session, estimatedTokens, windowTokens ?? 0, Date.now())) {
      // The host already failed a compaction at this estimate: the trim
      // above still applies and stays receipted, but re-requesting would
      // add a second driver to its retry loop.
      return;
    }
    deps.requestCompaction(sessionID, fired);
  });
}

type TrimOutcome = {
  readonly plan: TrimPlan;
  readonly removedTokens: number;
  readonly omissionCount: number;
};

// Single collection walk plus one batch store call: one index read, one
// append, each payload stringified and encoded exactly once. The build step
// maps resolved IDs to replacements without re-walking the messages.
async function trimRequest(
  sessionID: string,
  messages: readonly RequestMessage[],
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): Promise<TrimOutcome> {
  const batch = planTrimBatched(messages, { keepRecentTurns: deps.config.keepRecentTurns });

  const omittedRoot = join(deps.stateDirectory, "omitted");
  const stored = await storeOmissions(omittedRoot, sessionID, batch.requests);

  // The store is best-effort: payloads that cannot be persisted stay in
  // context instead of failing the request. A failed whole-batch store
  // resolves nothing, so the build leaves every part intact.
  const ids = stored.ok ? stored.value.ids : new Map<string, string>();
  const plan = batch.build(ids);
  const measurement = batch.measure(ids);

  if (stored.ok && !isContextStale(deps)) {
    const freshIds = new Set<string>();
    for (const key of stored.value.stored) {
      const id = stored.value.ids.get(key);
      if (id !== undefined) {
        freshIds.add(id);
      }
    }
    const session = sessionRuntime(runtime, sessionID);
    await runOpenCodeOmissionRetention(
      sessionID,
      omittedRoot,
      deps,
      session,
      runtime,
      freshIds,
      Date.now(),
    );
  }

  return {
    plan,
    removedTokens: measurement.removedTokens,
    omissionCount: measurement.omissionCount,
  };
}

// Best-effort retention sweeps; index rows survive as tombstones so notices
// re-emitted after pruning stay byte-identical. Protected IDs are this
// batch's freshly stored IDs so new notices never start out pointing at a
// file already deleted by the sweep that created them. Never gate on
// ids.size because ids maps all-time assigned keys including tombstones.
async function runOpenCodeOmissionRetention(
  sessionID: string,
  omittedRoot: string,
  deps: ContextManagementDeps,
  session: SessionRuntime,
  runtime: ContextRuntime,
  freshIds: ReadonlySet<string>,
  now: number,
): Promise<void> {
  const policy = toRetentionPolicy(deps.config);
  // Count-only sweep needs no stat and only runs when files were newly added.
  if (policy.maxPayloads !== null && freshIds.size > 0) {
    await pruneOmissions(
      omittedRoot,
      sessionID,
      { maxAgeMs: null, maxPayloads: policy.maxPayloads, maxBytes: null },
      now,
      freshIds,
    );
  }
  // A reload superseded this generation: never stamp shared throttle marks
  // or run retired-policy sweeps for the live generation to inherit.
  if (isContextStale(deps)) {
    return;
  }
  if (
    shouldRunOmissionSweep(session.lastOmissionFullSweepAt, now, OMISSION_FULL_SWEEP_INTERVAL_MS)
  ) {
    session.lastOmissionFullSweepAt = now;
    await pruneOmissions(omittedRoot, sessionID, policy, now, freshIds);
  }
  if (isContextStale(deps)) {
    return;
  }
  if (
    shouldRunOmissionSweep(
      runtime.lastGlobalOmissionSweepAt,
      now,
      GLOBAL_OMISSION_SWEEP_INTERVAL_MS,
    )
  ) {
    runtime.lastGlobalOmissionSweepAt = now;
    await sweepInactiveOmissions(
      omittedRoot,
      {
        inactiveAgeMs: policy.maxAgeMs,
        maxTotalBytes: DEFAULT_GLOBAL_OMISSION_MAX_BYTES,
        excludedSessionIds: new Set([sessionID]),
      },
      now,
    );
  }
}

// Shaping ownership: an external compaction engine's presence yields our
// checkpoint stack (snapshots, shaping, recall). Undefined means sole
// provider, so shaping stays active for existing callers and tests.
function isShapingActive(deps: Pick<ContextManagementDeps, "isShapingActive">): boolean {
  return deps.isShapingActive === undefined || deps.isShapingActive();
}
