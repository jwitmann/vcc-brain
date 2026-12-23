import { buildCompactionPrompt } from "@jwitmann/vcc-brain-core/context/compaction";
import { failureBackoffClear } from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { appendReceipt, type CompactReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  estimateContextTokens,
  type RequestMessage,
} from "@jwitmann/vcc-brain-core/context/tokens";
import { scrubToolContent } from "@jwitmann/vcc-brain-core/redact";
import type { RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";

export { DEFAULT_BRAIN_PATHS } from "@jwitmann/vcc-brain-core/memory/roots";

import { join } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { consumeStagedAnchor } from "./anchor.ts";

import {
  type ContextManagementDeps,
  type ContextRuntime,
  ensureRefusalReceipt,
  ensureSessionHydrated,
  isContextStale,
  PENDING_CAUSE_TTL_MS,
  reportReceiptFailureOnce,
  sessionRuntime,
} from "./runtime.ts";

// Prompt-shaped host compaction only. Brain never overrides `event.result`
// on OpenCode: the host summarizer always writes the summary. The hook only
// consumes a staged task anchor into `<compaction-instructions>` on the
// request system prompt (Brain paths plus omission-handle recovery
// via `vcc-brain-read_omitted`), writes one `engine: "shaped"` receipt, and
// arms the post-compaction preamble refresh when refresh is enabled. When
// `opencode-vcc-compaction` is present, stand-down skips this hook entirely.

export type CompactionHookDeps = Omit<ContextManagementDeps, "requestCompaction"> & {
  readonly brainPaths: readonly string[];
  // Scrubs staged free-text `<task-anchor>` fields before they enter the
  // model-bound compaction instructions, matching preamble anchor scrubbing.
  readonly redactPolicy: RedactPolicy;
  // Preamble refresh runs its own opt-in switch; the compaction hook only
  // arms the post-compaction re-render when refresh is enabled.
  readonly refreshEnabled: boolean;
  // Cache eviction for the anchor resume section: the preamble render is
  // cached per session, and the anchor lands on disk at compaction time,
  // after the entry was cached. Null when the caller owns no preamble
  // cache (the resume section then appears on the next fresh render).
  readonly onAnchorWritten: ((sessionID: string) => void) | null;
};

export function registerCompactionHook(
  context: Context,
  deps: CompactionHookDeps,
  runtime: ContextRuntime,
): void {
  context.session.hook("compaction", async event => {
    if (isContextStale(deps)) {
      return;
    }
    const sessionID = event.sessionID;
    await ensureSessionHydrated(deps.stateDirectory, runtime, sessionID);
    // A reload may have landed during hydration: re-check before consuming
    // the pending cause or writing the receipt.
    if (isContextStale(deps)) {
      return;
    }
    if (!deps.isBrainAvailable(sessionID)) {
      await ensureRefusalReceipt(deps.stateDirectory, runtime, sessionID, deps);
      return;
    }
    const session = sessionRuntime(runtime, sessionID);
    // The host honored a compaction attempt (ours or its own): the failure
    // backoff served its purpose, and a later failure re-arms it from
    // scratch. The ended event clears independently for attempts that never
    // reach this hook. Both the memory and the disk record clear, so a
    // restart after this point behaves unsuppressed.
    session.lastCompactionFailure = null;
    const backoffCleared = await failureBackoffClear(deps.stateDirectory, sessionID);
    // A reload during the clear must not let this retired generation set
    // refresh flags, consume the live generation's pendingCauses or anchors,
    // or write receipts into its state.
    if (isContextStale(deps)) {
      return;
    }
    if (!backoffCleared.ok) {
      reportReceiptFailureOnce(runtime, deps, sessionID, "compact");
    }
    if (deps.refreshEnabled) {
      // Compaction flushed the cache, so the next preamble check refreshes
      // on a fingerprint move without the cold-cache and floor gates.
      session.preambleRefreshPending = true;
    }

    const estimatedTokens = estimateContextTokens(
      session.estimator,
      event.messages as readonly RequestMessage[],
    );

    // The cause is recorded by our own compaction requesters; a host-initiated
    // compaction carries none and is labeled manual, as is a stale entry from
    // a requested-but-never-executed compaction past its TTL.
    const pending = runtime.pendingCauses.get(sessionID);
    const cause =
      pending !== undefined && Date.now() - pending.at <= PENDING_CAUSE_TTL_MS
        ? pending.cause
        : "manual";
    runtime.pendingCauses.delete(sessionID);

    // Anchor consume: a staged task anchor lands on disk now and its
    // rendered view rides into the shaped compaction prompt.
    const anchorView = await consumeStagedAnchor(
      deps.stateDirectory,
      runtime,
      sessionID,
      deps,
      new Date().toISOString(),
    );
    if (isContextStale(deps)) {
      return;
    }
    if (anchorView !== null && deps.onAnchorWritten !== null) {
      deps.onAnchorWritten(sessionID);
    }

    // Non-manual receipts are appended after the trim receipt that triggered
    // them and hydration seeds fired[trigger] from summarized. Read the exact
    // committed stamp from triggerState.fired[cause] (not session.lastEstimate,
    // which changes on non-committing passes between trigger and compaction)
    // so hydrated fired markers equal live fired state.
    const summarizedTokens =
      cause === "manual"
        ? Math.max(0, estimatedTokens)
        : Math.max(0, session.triggerState.fired[cause] ?? session.lastEstimate ?? estimatedTokens);
    const receipt: CompactReceipt = {
      kind: "compact",
      trigger: cause,
      at: new Date().toISOString(),
      summarized: summarizedTokens,
      engine: "shaped",
      summaryTokens: null,
    };
    // Anchor fields are operator/agent free text and the prompt asks the
    // summarizer to reproduce them verbatim: scrub before prompt build with
    // fail-closed refusal on detector failure (same boundary as preamble).
    const scrubbedAnchorView =
      anchorView === null ? null : scrubToolContent(anchorView, deps.redactPolicy);
    event.system.push({
      type: "text",
      text: buildCompactionPrompt({
        brainPaths: deps.brainPaths,
        recoveryRule: null,
        anchorView: scrubbedAnchorView,
      }),
    });
    const written = await appendReceipt(
      join(deps.stateDirectory, "context-log"),
      sessionID,
      receipt,
    );
    if (!written.ok) {
      reportReceiptFailureOnce(runtime, deps, sessionID, "compact");
    }
  });
}
