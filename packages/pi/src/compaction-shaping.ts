import { homedir } from "node:os";

import type { CompactionCause } from "@jwitmann/vcc-brain-core/context/compaction";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { PiContextManagementConfig } from "./context-config.ts";
import { loadPiContextConfig, piStateRoots } from "./context-handler.ts";
import { markPiRefreshPending } from "./refresh.ts";

// Pi compaction observation: the `session_before_compact` seam on this Pi
// version (0.85.1) returns only `{ cancel?, compaction? }` — there is no
// shaping return (`customInstructions` lives on the tree-navigation
// result, and `event.customInstructions` is the operator's own `/compact`
// text input, which pi-tuck already handles). The shaped-model-compaction
// path from packages/opencode-v2/src/compaction.ts therefore has no host
// lever here, and the deterministic verbatim override needs the VCC region
// compiler ported to Pi message shapes (a later round).
//
// So this module observes instead of shaping: on `session_compact` it
// records a `CompactReceipt` with engine "unknown" (a host-chosen backend
// the adapter cannot see — exactly the receipt variant for this case) so
// Pi compactions stay auditable in the same log as trims. When context
// management is disabled the adapter stays fully silent: no receipts, no
// handlers firing. Compaction decisions (cancel/override) are left to the
// host and pi-tuck; VCC Brain must never grow a competing compactor.
//
// When the host exposes a shaping return (or the verbatim compiler lands),
// re-attach core `buildCompactionPrompt` here — the Pi trim port already
// satisfies its default omission-store recovery rule.
export function piCompactionCause(reason: "manual" | "threshold" | "overflow"): CompactionCause {
  if (reason === "threshold") return "ratio";
  if (reason === "overflow") return "hard-cap";
  return "manual";
}

export function registerPiCompactionShaping(pi: ExtensionAPI): void {
  pi.on("session_compact", async (event, context) => {
    let config: PiContextManagementConfig;
    try {
      config = await loadPiContextConfig(homedir());
    } catch {
      return;
    }
    if (!config.enabled) {
      return;
    }
    let sessionID: string;
    let sessionDir: string;
    try {
      sessionID = context.sessionManager.getSessionId();
      sessionDir = context.sessionManager.getSessionDir();
    } catch {
      return;
    }
    await appendReceipt(piStateRoots(sessionDir).receiptRoot, sessionID, {
      kind: "compact",
      trigger: piCompactionCause(event.reason),
      at: new Date().toISOString(),
      summarized: Math.max(0, event.compactionEntry.tokensBefore),
      engine: "unknown",
      summaryTokens: null,
    });
    // The cache flushed by construction: arm the one-shot refresh bypass
    // so the next preamble evaluation re-renders past the estimate floor.
    markPiRefreshPending(sessionID);
  });
}
