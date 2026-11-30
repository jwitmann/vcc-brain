import { homedir } from "node:os";

import { buildCompactionPrompt } from "@jwitmann/vcc-brain-core/context/compaction";
import {
  EMPTY_TRIGGER_STATE,
  evaluateTrigger,
  type TriggerEvent,
} from "@jwitmann/vcc-brain-core/context/triggers";
import { DEFAULT_BRAIN_PATHS } from "@jwitmann/vcc-brain-core/memory/roots";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { PiContextManagementConfig } from "./context-config.ts";
import { loadPiContextConfig, piStateRoots } from "./context-handler.ts";
import {
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  piSessionDir,
  piSessionID,
  type PiSessionRuntime,
} from "./session-runtime.ts";

// Pi threshold triggers: the `turn_end`/`agent_end` counterpart of the
// opencode request/task-complete triggers. On `turn_end` the handler
// evaluates the host-reported usage (`getContextUsage`) through core
// `evaluateTrigger` ("request" event); on `agent_end` it evaluates
// ("task-complete" event, gated by `compactOnComplete` + floor in core).
// A firing trigger calls `ctx.compact()` — and this is where Pi shaping
// actually lands: `CompactOptions.customInstructions` rides the
// self-requested compaction, so the host summarizer receives the
// Brain-referencing instructions even though `session_before_compact`
// offers no shaping return. Dedup state is per session (core
// `TriggerState` silences repeat fires until real growth returns) and
// resets on session shutdown.
//
// The instructions builder mirrors the opencode shaped path: Brain
// partition paths referenced (never inlined), the default omission-store
// recovery rule (Pi has a trim port), no anchor view.
export function buildPiTriggerInstructions(): string {
  return buildCompactionPrompt({
    brainPaths: [...DEFAULT_BRAIN_PATHS],
    recoveryRule: null,
    anchorView: null,
  });
}

export async function maybeRequestCompaction(
  triggerEvent: TriggerEvent,
  context: ExtensionContext,
  runtime: PiSessionRuntime,
): Promise<{ readonly requested: boolean }> {
  let config: PiContextManagementConfig;
  try {
    config = await loadPiContextConfig(homedir());
  } catch {
    return { requested: false };
  }
  if (!config.enabled) {
    return { requested: false };
  }
  const sessionID = piSessionID(context);
  if (sessionID === null) {
    return { requested: false };
  }
  const sessionDir = piSessionDir(context);
  if (sessionDir === null) {
    return { requested: false };
  }
  if (!isPiBrainAvailable(runtime, sessionID)) {
    await ensurePiBrainRefusal(runtime, piStateRoots(sessionDir).receiptRoot, sessionID);
    return { requested: false };
  }
  const usage = context.getContextUsage();
  if (usage === undefined || usage === null || usage.tokens === null) {
    return { requested: false };
  }
  const decision = evaluateTrigger(
    runtime.triggerState.get(sessionID) ?? EMPTY_TRIGGER_STATE,
    triggerEvent,
    usage.tokens,
    usage.contextWindow,
    {
      ratio: config.ratio,
      hardCapTokens: config.hardCapTokens,
      compactOnComplete: config.compactOnComplete,
      compactFloorTokens: config.compactFloorTokens,
    },
  );
  runtime.triggerState.set(sessionID, decision.state);
  if (decision.fire === null) {
    return { requested: false };
  }
  try {
    context.compact({ customInstructions: buildPiTriggerInstructions() });
  } catch {
    return { requested: false };
  }
  return { requested: true };
}

export function registerPiTriggers(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  pi.on("turn_end", async (_event, context) => {
    await maybeRequestCompaction("request", context, runtime);
  });
  pi.on("agent_end", async (_event, context) => {
    await maybeRequestCompaction("task-complete", context, runtime);
  });
}
