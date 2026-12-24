import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type CacheBaseline,
  compareCacheBaselines,
  createCacheBaseline,
  normalizePiBaselines,
  piCurrentToolsSignature,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  appendReceipt,
  type CacheStepReceipt,
  isCacheStepReceipt,
} from "@jwitmann/vcc-brain-core/context/receipts";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { loadPiContextConfig, piStateRoots } from "./context-handler.ts";
import {
  isPiBrainAvailable,
  type PiSessionRuntime,
  piSessionCacheStepState,
  piSessionDir,
  piSessionID,
} from "./session-runtime.ts";

// Log-only live `cache-step` telemetry on Pi (`source: "live"`, `harness: "pi"`).
// Captures full outbound baselines from `context_with_system` on two-phase
// `emitContext` hosts (Pi 1.10+, where `context` sees non-system messages only
// and `restoreSystemMessages` reattaches the leading `system` head) and from
// `context` exit on single-phase Pi 0.85.x hosts (where `context` carries the
// message transcript and `context_with_system` is never dispatched; `0.85.x`
// holds system prompt and tools separately on `context`/`agent.state`, outside
// `context.messages`). Pairs once with
// each finalized assistant `message_end` (emitted inside `streamAssistantResponse`
// before tools run or the next turn's `context` pass). Never registers `turn_end` (last-wins
// boundary decision seam) and never returns `{ message }` from `message_end`,
// so message state, session persistence, and pi-tuck coexistence stay untouched.
// Receipts append via Core `appendReceipt` to Pi's per-session receipt root
// `<sessionDir>/vcc-brain/receipts/<sessionID>.log` (the same directory trim,
// refusal, compaction, refresh, and reminder receipts already use, and whose
// hydration already ignores `cache-step` lines). Never touches trigger, trim,
// compaction, or refresh state.

const MAX_EPOCH_MS = 8_640_000_000_000_000;

function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function pairPiModelKey(provider: unknown, model: unknown): string | null {
  return typeof provider === "string"
    && provider !== ""
    && typeof model === "string"
    && model !== ""
    ? `${provider}/${model}`
    : null;
}

// `context_with_system` exists on two-phase `emitContext` hosts (Pi 1.10+) and is
// absent from workspace `0.85.1` overload types. Host `loader.js` `on(event, handler)`
// pushes any string key into `extension.handlers` without runtime validation, so
// registering it on Pi 0.85.x is inert (never dispatched). Single narrowing cast
// via intersection keeps the `ExtensionAPI` overloads intact.
type PiContextWithSystemApi = {
  readonly on: (
    event: "context_with_system",
    handler: (
      event: { readonly type: "context_with_system"; readonly messages: readonly unknown[] },
      context: ExtensionContext,
    ) => Promise<void>,
  ) => void;
};

export function clearPiCacheStepPending(runtime: PiSessionRuntime, sessionID: string | null): void {
  if (sessionID === null) return;
  const state = runtime.cacheStepState.get(sessionID);
  if (state !== undefined) state.pending = null;
}

// Baseline store shared by `context` (single-phase hosts) and `context_with_system`
// (two-phase hosts). Clears pending up front, gates on `isPiBrainAvailable`,
// `contextManagement.enabled`, `sessionDir`, and `runtime.epoch` (checked again
// after the config await), then precomputes `normalizePiBaselines` token counts
// and tool signature once. `systemToolsInMessages` states whether the host
// transcript guarantees system/tool declarations inside `messages` (`true` on
// `context_with_system`, `false` on `0.85.x` `context` where tools live outside
// `messages`); when false and no `system` records exist, `toolsSignature` stays
// `null` so `toolsChanged` reports unknown (`null`) rather than a false `false`.
// Never mutates `messages` or throws.
async function storePiCacheStepBaseline(
  messages: readonly unknown[],
  context: ExtensionContext,
  runtime: PiSessionRuntime,
  loadBlock: (() => Promise<unknown>) | undefined,
  systemToolsInMessages: boolean,
): Promise<void> {
  const epoch = runtime.epoch;
  try {
    const sessionID = piSessionID(context);
    if (sessionID === null) return;

    const state = piSessionCacheStepState(runtime, sessionID);
    state.pending = null;
    if (!isPiBrainAvailable(runtime, sessionID)) return;
    if (piSessionDir(context) === null) return;

    // Broken config is already surfaced by `maybeTrimPiContext` on the same
    // `context` pass; log-only telemetry skips quietly without double-notifying.
    const config = await loadPiContextConfig(context.cwd, loadBlock).catch(() => null);
    if (config === null || !config.enabled) return;
    if (
      epoch !== runtime.epoch
      || !isPiBrainAvailable(runtime, sessionID)
      || runtime.cacheStepState.get(sessionID) !== state
    ) {
      return;
    }

    const records = messages.filter(isRecord);
    const systemMessages = records.filter(message => message.role === "system");
    const baselineMessages = normalizePiBaselines(records);
    const toolsSignature =
      systemMessages.length > 0 || systemToolsInMessages
        ? piCurrentToolsSignature(systemMessages)
        : null;
    const modelKey =
      context.model === undefined ? null : pairPiModelKey(context.model.provider, context.model.id);

    state.pending = {
      modelKey,
      toolsSignature,
      messages: baselineMessages,
    };
  } catch {
    // Observation never throws into context transforms; pending was cleared above.
  }
}

// Fallback `context`-exit capture for single-phase hosts (Pi 0.85.x, where
// `context` carries the message transcript without system prompt or tool
// declarations — those are passed separately as `llmContext.systemPrompt`/
// `tools` on `0.85.x`). On two-phase hosts once `context_with_system` has been
// observed (`contextWithSystemSeen`), `context` defers to `context_with_system`
// so it neither tokenizes twice per step nor stores incomplete baselines.
// `loadBlock` is the `context` pass's shared memoized config loader. Never throws.
export async function capturePiCacheStepContext(
  messages: readonly unknown[],
  context: ExtensionContext,
  runtime: PiSessionRuntime,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<void> {
  try {
    if (runtime.contextWithSystemSeen) return;
    await storePiCacheStepBaseline(messages, context, runtime, loadBlock, false);
  } catch {
    // Observation never throws into `context`.
  }
}

// Registers Pi context and finish observers for live `cache-step` pairing.
// `context_with_system` returns `undefined` (never `{ messages }`), so host
// `currentMessages = handlerResult?.messages ?? currentMessages` keeps the exact
// array untouched. `message_end` also returns `undefined` (never `{ message }`).
// `message_end` handlers run sequentially awaited inside host `emitMessageEnd`
// and `Agent` `processEvents` before the next turn's `context` pass, so awaiting
// the receipt write here keeps baselines and log lines in causal step order with
// no background write queue needed.
export function registerPiCacheStep(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  (pi as ExtensionAPI & PiContextWithSystemApi).on(
    "context_with_system",
    async (event, context) => {
      try {
        runtime.contextWithSystemSeen = true;
        await storePiCacheStepBaseline(event.messages, context, runtime, undefined, true);
      } catch {
        // Observation never throws into context transforms.
      }
    },
  );
  pi.on("message_end", async (event, context) => {
    await emitPiCacheStep(event.message, context, runtime);
  });
}

async function emitPiCacheStep(
  rawMessage: unknown,
  context: ExtensionContext,
  runtime: PiSessionRuntime,
): Promise<void> {
  const epoch = runtime.epoch;
  try {
    if (!isRecord(rawMessage) || rawMessage.role !== "assistant") return;

    const sessionID = piSessionID(context);
    if (sessionID === null) return;

    const state = piSessionCacheStepState(runtime, sessionID);
    const pending = state.pending;
    // Consume-once synchronously before any `await`: non-qualifying responses
    // or disabled gates never leave a baseline behind for a later message.
    state.pending = null;
    const sessionDir = piSessionDir(context);
    if (pending === null || sessionDir === null) return;

    if (
      typeof rawMessage.stopReason !== "string"
      || rawMessage.stopReason === "error"
      || rawMessage.stopReason === "aborted"
    ) {
      return;
    }
    const endedAtMs = rawMessage.timestamp;
    if (
      typeof endedAtMs !== "number"
      || !Number.isFinite(endedAtMs)
      || Math.abs(endedAtMs) > MAX_EPOCH_MS
    ) {
      return;
    }
    const usage = rawMessage.usage;
    if (!isRecord(usage)) return;
    const input = nonNegativeFiniteOrNull(usage.input);
    if (input === null) return;
    if (!isPiBrainAvailable(runtime, sessionID)) return;

    const config = await loadPiContextConfig(context.cwd, undefined).catch(() => null);
    if (config === null || !config.enabled) return;
    if (
      epoch !== runtime.epoch
      || !isPiBrainAvailable(runtime, sessionID)
      || runtime.cacheStepState.get(sessionID) !== state
    ) {
      return;
    }

    const modelKey = pairPiModelKey(rawMessage.provider, rawMessage.model) ?? pending.modelKey;
    const current: CacheBaseline = createCacheBaseline({
      endedAtMs,
      modelKey,
      toolsSignature: pending.toolsSignature,
      messages: pending.messages,
    });
    const comparison = compareCacheBaselines(state.lastBaseline, current);
    const receipt: CacheStepReceipt = {
      kind: "cache-step",
      harness: "pi",
      source: "live",
      sessionId: sessionID,
      // Pi entries carry hex string ids, not numeric host sequences (harvester `seq: null`).
      seq: null,
      at: new Date(endedAtMs).toISOString(),
      endedAtMs,
      modelKey,
      input,
      cacheRead: nonNegativeFiniteOrNull(usage.cacheRead),
      cacheWrite: nonNegativeFiniteOrNull(usage.cacheWrite),
      costUsd: nonNegativeFiniteOrNull(isRecord(usage.cost) ? usage.cost.total : undefined),
      sameModel: comparison.sameModel,
      systemChanged: comparison.systemChanged,
      toolsChanged: comparison.toolsChanged,
      prefixCommonTokensEst: comparison.prefixCommonTokensEst,
      prefixTotalTokensEst: comparison.prefixTotalTokensEst,
      msSincePrevStep: comparison.msSincePrevStep,
      // Pi harvester also records `cacheTtlMs: null` (promptCache is per retention tier).
      cacheTtlMs: null,
    };
    if (!isCacheStepReceipt(receipt)) return;

    // Pi convention for log-only receipts (`compaction-shaping.ts` /
    // `context-handler.ts`): best-effort silent write — never `console.*`,
    // toast, or status. Failed writes leave `lastBaseline` unadvanced so the
    // next recorded receipt compares against the last persisted baseline.
    const written = await appendReceipt(piStateRoots(sessionDir).receiptRoot, sessionID, receipt);
    if (!written.ok) return;
    if (epoch !== runtime.epoch || runtime.cacheStepState.get(sessionID) !== state) return;
    state.lastBaseline = current;
  } catch {
    // Never reject into `emitMessageEnd` (host routes handler rejections to extension_error).
  }
}
