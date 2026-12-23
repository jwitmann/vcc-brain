import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { estimateEntryTokens } from "@jwitmann/vcc-brain-core/context/compiler";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";

import type { PiContextManagementConfig } from "./context-config.ts";
import { loadPiContextConfig, piStateRoots } from "./context-handler.ts";
import { markPiRefreshPending } from "./refresh.ts";
import {
  clearPiCompactionFailure,
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  type PiSessionRuntime,
  piSessionDir,
  piSessionID,
  recordPiCompactionFailure,
} from "./session-runtime.ts";

// Brain TTL for a self-initiated compaction request: entries older than this
// are treated as unrelated host cuts rather than attributing a much later
// compaction to an old request.
export const PENDING_REQUEST_TTL_MS = 10 * 60 * 1000;

// Pi compaction lifecycle only (no `session_before_compact` override and no
// local `vcc` compiler checkpoint). Backstop self-requested compactions pass
// `customInstructions` (`buildPiTriggerInstructions`) through `ctx.compact`,
// so Pi's native summarizer uses them directly. Under `pi-tuck` coexistence
// `ctx.compact` runs without custom instructions and pi-tuck may supply the
// cut (`fromExtension: true`).
//
// Receipt attribution and trigger parity:
// - A completion consumes a TTL-valid entry in `pendingCompactionRequests`
//   (deleted either way so entries never leak). That map is populated ONLY by
//   Brain's own `runPiIdleCompactionDispatch`, so its presence is the exact
//   discriminator for "Brain dispatched this compaction" — independent of
//   `fromExtension` (pi-tuck supplying the summary for our request still sets
//   `fromExtension: true`, and must still replay live `fired` parity).
// - `engine` is `"shaped"` only when `shapedInstructions && !fromExtension`
//   (Brain instructions actually drove the default host summary); otherwise
//   `"unknown"` (host summary without Brain instructions, or pi-tuck cut).
// - On matched Brain dispatches `trigger = pending.cause` and
//   `summarized = pending.estimate` (the exact `usage.tokens` stamped into
//   live `triggerState.fired[cause]` at dispatch). On all non-Brain cuts
//   (host `threshold`/`overflow`/`manual` or another extension's autonomous
//   cut) `trigger = "manual"`, which `ensurePiSessionHydrated` never replays
//   into `fired` — matching live `triggerState` which also left `fired`
//   untouched for host-initiated cuts.
//
// Bookkeeping (`lastCompactionAtBySession`, pending consume, failure backoff
// clear) runs even when `contextManagement.enabled` is false, mirroring the
// failure-backoff rule so enable/disable flaps never inherit stale guards.
export function registerPiCompactionLifecycle(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  pi.on("session_compact", async (event, context) => {
    const sessionID = piSessionID(context);
    if (sessionID === null) {
      return;
    }
    const now = Date.now();
    const generation = runtime.epoch;
    runtime.lastCompactionAtBySession.set(sessionID, now);
    const pendingEntry = runtime.pendingCompactionRequests.get(sessionID);
    runtime.pendingCompactionRequests.delete(sessionID);
    const pending =
      pendingEntry !== undefined && now - pendingEntry.at <= PENDING_REQUEST_TTL_MS
        ? pendingEntry
        : null;

    const sessionDir = piSessionDir(context);
    if (sessionDir !== null) {
      await clearPiCompactionFailure(runtime, piStateRoots(sessionDir).base, sessionID);
    }

    let config: PiContextManagementConfig;
    try {
      config = await loadPiContextConfig(homedir(), undefined);
    } catch {
      return;
    }
    if (!config.enabled) {
      return;
    }
    if (!isPiBrainAvailable(runtime, sessionID)) {
      if (sessionDir !== null) {
        await ensurePiBrainRefusal(runtime, piStateRoots(sessionDir).receiptRoot, sessionID);
      }
      return;
    }
    if (sessionDir === null || generation !== runtime.epoch) {
      return;
    }

    const compacted = event as {
      readonly reason?: "manual" | "threshold" | "overflow";
      readonly fromExtension?: unknown;
      readonly compactionEntry?: { readonly summary?: unknown; readonly tokensBefore?: unknown };
    };
    const fromExtension = compacted.fromExtension === true;
    const summary =
      typeof compacted.compactionEntry?.summary === "string"
        ? compacted.compactionEntry.summary
        : "";
    const engine: "shaped" | "unknown" =
      pending?.shapedInstructions === true && !fromExtension ? "shaped" : "unknown";
    const trigger = pending === null ? "manual" : pending.cause;
    const summarized =
      pending !== null
        ? pending.estimate
        : Math.max(
            0,
            typeof compacted.compactionEntry?.tokensBefore === "number"
              ? compacted.compactionEntry.tokensBefore
              : 0,
          );

    await appendReceipt(piStateRoots(sessionDir).receiptRoot, sessionID, {
      kind: "compact",
      trigger,
      at: new Date().toISOString(),
      summarized,
      engine,
      summaryTokens: summary.length > 0 ? estimateEntryTokens(summary) : null,
    });
    // The cache flushed by construction: arm the one-shot refresh bypass so
    // the next preamble evaluation re-renders past the estimate floor.
    markPiRefreshPending(runtime, sessionID);
  });

  pi.on("session_compact_failed", async (event, context) => {
    const sessionID = piSessionID(context);
    if (sessionID === null) {
      return;
    }
    runtime.pendingCompactionRequests.delete(sessionID);
    // Aborts and cancels (user Escape or pi-tuck refusing a threshold gate)
    // are not failures: never back off future Brain requests for them.
    if (event.aborted) {
      return;
    }
    // Non-abort failure: back off our own requests so we never add a second
    // driver to the host's retry loop. Recorded regardless of the enabled
    // switch — suppression protects the host loop, not our features.
    // Skipped when the estimate is unknown.
    let usage: number | null;
    try {
      usage = context.getContextUsage()?.tokens ?? null;
    } catch {
      return;
    }
    if (typeof usage !== "number") {
      return;
    }
    const sessionDir = piSessionDir(context);
    if (sessionDir === null) {
      return;
    }
    await recordPiCompactionFailure(runtime, piStateRoots(sessionDir).base, sessionID, usage);
  });
}
