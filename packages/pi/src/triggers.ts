import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildCompactionPrompt } from "@jwitmann/vcc-brain-core/context/compaction";
import {
  EMPTY_TRIGGER_STATE,
  evaluateTrigger,
  type TriggerKind,
  type TriggerState,
} from "@jwitmann/vcc-brain-core/context/triggers";
import { DEFAULT_BRAIN_PATHS } from "@jwitmann/vcc-brain-core/memory/roots";

import type { PiContextManagementConfig } from "./context-config.ts";
import { loadPiContextConfig, piStateRoots, resolvePiTuckPresent } from "./context-handler.ts";
import {
  ensurePiBrainRefusal,
  ensurePiSessionHydrated,
  isPiBrainAvailable,
  type PiSessionRuntime,
  piSessionDir,
  piSessionID,
  piShouldSuppressCompactionRequest,
} from "./session-runtime.ts";

// Safe idle compaction triggers for Pi. Pi's `ctx.compact()` wrapper calls
// `AgentSession.compact()`, which starts with `await this.abort()`: calling it
// inside `turn_end`, `agent_end`, or `agent_before_settle` can abort a live or
// imminent follow-up run. Brain therefore never calls `ctx.compact` in those
// hooks (and registers no `turn_end` handler). Instead `agent_end` only
// records `runEndedAtBySession`, and `agent_settled` (fired after Pi already
// cleared `_isAgentRunActive = false`, when `isIdle()` is true) evaluates
// triggers and schedules a `setTimeout(..., 0)` idle dispatch that re-checks
// `isIdle()` and generation synchronously before calling `context.compact`.
//
// Coexistence (`pi-tuck` present): `"request"` pressure stands down (pi-tuck
// owns pressure cuts) and only `"task-complete"` (`compactOnComplete` +
// floor) runs — with `customInstructions: undefined` so pi-tuck's own
// cut logic and entryId-based summaries govern without foreign instructions.
// Backstop (no `pi-tuck`): pressure and `compactOnComplete` both run
// (pressure wins ties via the DSH `events.ts` branch-pick pattern) and pass
// `buildPiTriggerInstructions()` `customInstructions` to the host summarizer.

export function buildPiTriggerInstructions(): string {
  return buildCompactionPrompt({
    brainPaths: [...DEFAULT_BRAIN_PATHS],
    recoveryRule: null,
    anchorView: null,
  });
}

export type PiIdleCompactionDispatchArgs = {
  readonly generation: number;
  readonly sessionID: string;
  readonly firedKind: TriggerKind;
  readonly nextState: TriggerState;
  readonly estimate: number;
  readonly piTuck: boolean;
  readonly runEndedAt: number;
  readonly now: number;
};

// Synchronous post-settle dispatch. Returns true iff `context.compact` was
// called without a synchronous throw. Never throws into a timer; commits
// `pendingCompactionRequests` and `triggerState` only on successful call.
// `onError` covers rejections that never emitted `session_compact_failed`
// (AgentSession.compact awaits `this.abort()` before its `try` block): only
// while `pending` is still this exact request object does it delete our
// entry and restore prior `triggerState` without touching failure backoff.
// Normal failures emit `session_compact_failed` first (consuming `pending`
// and recording backoff), so `onError` then no-ops.
export function runPiIdleCompactionDispatch(
  context: ExtensionContext,
  runtime: PiSessionRuntime,
  args: PiIdleCompactionDispatchArgs,
): boolean {
  if (args.generation !== runtime.epoch) {
    return false;
  }
  try {
    if (!context.isIdle()) {
      return false;
    }
    if (context.hasPendingMessages()) {
      return false;
    }
  } catch {
    return false;
  }
  if (
    args.runEndedAt > 0
    && (runtime.lastCompactionAtBySession.get(args.sessionID) ?? 0) >= args.runEndedAt
  ) {
    return false;
  }
  if (!isPiBrainAvailable(runtime, args.sessionID)) {
    return false;
  }

  const customInstructions = args.piTuck ? undefined : buildPiTriggerInstructions();
  const shapedInstructions = !args.piTuck;
  const previousTriggerState = runtime.triggerState.get(args.sessionID);
  const pendingRequest = {
    cause: args.firedKind,
    estimate: args.estimate,
    shapedInstructions,
    at: args.now,
  };
  try {
    context.compact({
      customInstructions,
      onError: () => {
        if (runtime.pendingCompactionRequests.get(args.sessionID) !== pendingRequest) {
          return;
        }
        runtime.pendingCompactionRequests.delete(args.sessionID);
        if (previousTriggerState === undefined) {
          runtime.triggerState.delete(args.sessionID);
        } else {
          runtime.triggerState.set(args.sessionID, previousTriggerState);
        }
      },
    });
  } catch {
    // Dispatch failed synchronously: leave fired and pending unstamped so a
    // later settle can retry without phantom dedup.
    return false;
  }
  runtime.pendingCompactionRequests.set(args.sessionID, pendingRequest);
  runtime.triggerState.set(args.sessionID, args.nextState);
  return true;
}

// Evaluates triggers on an idle `agent_settled` event and schedules the
// post-settle timer. `evaluateTrigger` is pure: neither `triggerState` nor
// `pendingCompactionRequests` is touched unless the timer dispatch lands.
export async function evaluatePiIdleCompaction(
  context: ExtensionContext,
  runtime: PiSessionRuntime,
  pi: ExtensionAPI,
  now: number,
): Promise<void> {
  try {
    if (!context.isIdle()) {
      return;
    }
  } catch {
    return;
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

  const sessionID = piSessionID(context);
  const sessionDir = piSessionDir(context);
  if (sessionID === null || sessionDir === null) {
    return;
  }
  const roots = piStateRoots(sessionDir);
  await ensurePiSessionHydrated(runtime, roots.receiptRoot, roots.base, sessionID);
  if (!isPiBrainAvailable(runtime, sessionID)) {
    await ensurePiBrainRefusal(runtime, roots.receiptRoot, sessionID);
    return;
  }

  let usage: ReturnType<ExtensionContext["getContextUsage"]>;
  try {
    usage = context.getContextUsage();
    if (!context.isIdle()) {
      return;
    }
  } catch {
    return;
  }
  if (
    usage === undefined
    || usage === null
    || typeof usage.tokens !== "number"
    || !Number.isFinite(usage.tokens)
  ) {
    return;
  }

  const piTuck = resolvePiTuckPresent(runtime, pi, undefined);
  const triggerConfig = {
    ratio: config.ratio,
    hardCapTokens: config.hardCapTokens,
    compactOnComplete: config.compactOnComplete,
    compactFloorTokens: config.compactFloorTokens,
  };
  const baseState = runtime.triggerState.get(sessionID) ?? EMPTY_TRIGGER_STATE;
  const decision = piTuck
    ? evaluateTrigger(baseState, "task-complete", usage.tokens, usage.contextWindow, triggerConfig)
    : (() => {
        const pressure = evaluateTrigger(
          baseState,
          "request",
          usage.tokens,
          usage.contextWindow,
          triggerConfig,
        );
        const complete = evaluateTrigger(
          pressure.state,
          "task-complete",
          usage.tokens,
          usage.contextWindow,
          triggerConfig,
        );
        return pressure.fire !== null ? pressure : complete;
      })();

  if (decision.fire === null) {
    return;
  }
  if (
    piShouldSuppressCompactionRequest(runtime, sessionID, usage.tokens, usage.contextWindow, now)
  ) {
    // Suppressed, not satisfied: keep previous fired marker so cooldown
    // expiry re-evaluates against the last real request.
    return;
  }

  const args: PiIdleCompactionDispatchArgs = {
    generation: runtime.epoch,
    sessionID,
    firedKind: decision.fire,
    nextState: decision.state,
    estimate: usage.tokens,
    piTuck,
    runEndedAt: runtime.runEndedAtBySession.get(sessionID) ?? 0,
    now,
  };
  // Plain setTimeout(..., 0) without .unref() keeps timer typings portable
  // and runs after the host finishes its own settle handlers.
  setTimeout(() => {
    try {
      runPiIdleCompactionDispatch(context, runtime, args);
    } catch {
      // Never throw from a timer into the host.
    }
  }, 0);
}

export function registerPiTriggers(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  pi.on("agent_end", (_event, context) => {
    const sessionID = piSessionID(context);
    if (sessionID !== null) {
      runtime.runEndedAtBySession.set(sessionID, Date.now());
    }
  });
  pi.on("agent_settled", async (event, context) => {
    if ((event as { readonly aborted?: unknown }).aborted === true) {
      return;
    }
    await evaluatePiIdleCompaction(context, runtime, pi, Date.now());
  });
}
