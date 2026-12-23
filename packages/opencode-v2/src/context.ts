import { join } from "node:path";
import { appendReceipt, type TrimReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  DEFAULT_GLOBAL_OMISSION_MAX_BYTES,
  GLOBAL_OMISSION_SWEEP_INTERVAL_MS,
  OMISSION_FULL_SWEEP_INTERVAL_MS,
  pruneOmissions,
  shouldRunOmissionSweep,
  storeOmissions,
  sweepInactiveOmissions,
} from "@jwitmann/vcc-brain-core/context/store";
import {
  countRequestMessagesTokens,
  estimatePostTrimTokens,
  type RequestMessage,
  scaleTokens,
} from "@jwitmann/vcc-brain-core/context/tokens";
import { evaluateTrigger, exceedsThresholds } from "@jwitmann/vcc-brain-core/context/triggers";
import { planTrimBatched, type TrimPlan } from "@jwitmann/vcc-brain-core/context/trim";
import type { Context } from "@opencode/plugin/promise/plugin";
import { rememberSnapshot } from "./compaction-snapshot.ts";
import { toRetentionPolicy, toTriggerConfig } from "./context-config.ts";
import {
  type ContextManagementDeps,
  type ContextRuntime,
  ensureRefusalReceipt,
  ensureSessionHydrated,
  isContextStale,
  reportReceiptFailureOnce,
  resolveWindowTokens,
  type SessionRuntime,
  sessionRuntime,
  shouldSuppressCompactionRequest,
} from "./runtime.ts";

// Registers the session "context" hook: estimate the request, apply the trim
// plan as per-request part replacements (hook content replacements are not
// written back to session history on current hosts, so they reapply on every
// over-threshold request), evaluate the ratio and hard-cap triggers, and
// request compaction when the calibrated post-trim estimate stays over
// threshold. Dedup state and a trim receipt commit only when replacements or
// a forwarded compaction actually occur. All logic lives in core; this module
// only wires host inputs to core functions.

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
    // A reload during hydration may have superseded this generation before
    // it touches Brain refusals, shared runtime fields, or snapshots.
    if (isContextStale(deps)) {
      return;
    }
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

    // Tokenize untrimmed messages once per pass; the calibrated scale converts
    // local counts to provider-comparable estimates both before and after trim.
    const untrimmedLocalTokens = countRequestMessagesTokens(event.messages);
    const estimatedTokens = scaleTokens(session.estimator, untrimmedLocalTokens);
    const windowTokens = await resolveWindowTokens(context, session, event.model);
    // Window lookup may await the catalog across a reload: never let a
    // superseded generation overwrite live estimates or outbound local size.
    if (isContextStale(deps)) {
      return;
    }
    session.lastEstimate = estimatedTokens;

    // Trim applies on every over-threshold request: hook content replacements
    // are not persisted to session history on current hosts, so each request
    // re-applies the same trim deterministically. Outbound local size is also
    // recorded below threshold so every finished step anchors cleanly.
    if (!exceedsThresholds(estimatedTokens, windowTokens ?? 0, config)) {
      session.lastOutboundLocalTokens = untrimmedLocalTokens;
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
    session.lastOutboundLocalTokens = Math.max(0, untrimmedLocalTokens - trimResult.removedTokens);

    const estimateAfterTrim = estimatePostTrimTokens(
      session.estimator,
      untrimmedLocalTokens,
      trimResult.removedTokens,
    );
    const decision = evaluateTrigger(
      session.triggerState,
      "request",
      estimatedTokens,
      windowTokens ?? 0,
      toTriggerConfig(config),
    );
    // The request path only produces ratio and hard-cap triggers; the
    // task-complete trigger belongs to the event path.
    if (decision.fire === null || decision.fire === "task-complete") {
      return;
    }
    const fired = decision.fire;

    let compactionForwarded = false;
    if (
      exceedsThresholds(estimateAfterTrim, windowTokens ?? 0, config)
      && !shouldSuppressCompactionRequest(session, estimateAfterTrim, windowTokens ?? 0, Date.now())
    ) {
      // Threshold compaction requests flow to the setup-owned forwarder,
      // which drops pressure causes while shaping stands down (returns false
      // there) and always forwards task-complete relief. Failure backoff is
      // checked against the calibrated post-trim estimate.
      compactionForwarded = deps.requestCompaction(sessionID, fired);
    }

    // Commit rule: record dedup state and write a trim receipt only when this
    // pass replaced at least one part or actually forwarded a compaction.
    // Zero-effect passes leave fired state untouched so live state and restart
    // hydration stay identical and a later bulky request within the dedup
    // window is never swallowed by an effect-less fire.
    if (trimResult.omissionCount === 0 && !compactionForwarded) {
      return;
    }
    if (isContextStale(deps)) {
      return;
    }
    session.triggerState = decision.state;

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
