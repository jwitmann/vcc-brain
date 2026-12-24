import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { type GenerateOptions, isAgentLoopRequest, type StreamChunk } from "@deepseek-ai/dsh-llm";
import {
  type CacheBaselineMessage,
  cacheMessageFromParts,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
  normalizeDshParts,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  appendReceipt,
  type CacheStepReceipt,
  isCacheStepReceipt,
} from "@jwitmann/vcc-brain-core/context/receipts";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { type DshDeps, type DshRuntime, isDshStale, sessionRuntime } from "./runtime.ts";

// Log-only live `cache-step` telemetry for DSH. Observes agent-loop requests at
// the `llm/stream` waterfall (marked by host `markAgentLoopRequest`, so
// compaction, auto-review, and other one-shot calls never match) and pairs each
// finished step's `assistant/message` durable event once with the latest
// outbound request baseline. Never mutates requests, stream chunks, or decision
// state, and never throws into the host.

const MAX_EPOCH_MS = 8_640_000_000_000_000;

export type DshCacheStepDeps = DshDeps & {
  readonly enabled: boolean;
  // Synchronous per-project config reader backed by the mtime cache warmed by
  // async hooks (`system-prompt/assemble`, `turn/end`); `undefined` for a
  // session falls back to profile `enabled`, matching `shaping.ts`.
  readonly configForSession:
    | ((sessionId: string) => { readonly enabled: boolean } | undefined)
    | undefined;
};

function isEnabledForSession(deps: DshCacheStepDeps, sessionId: string): boolean {
  if (deps.configForSession === undefined) return deps.enabled;
  return deps.configForSession(sessionId)?.enabled ?? deps.enabled;
}

function pairDshModelKey(provider: unknown, model: unknown): string | null {
  return typeof provider === "string"
    && provider !== ""
    && typeof model === "string"
    && model !== ""
    ? `${provider}/${model}`
    : null;
}

function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Synchronous observation inside `llm/stream`: stores the outbound baseline in
// the session's single pending slot and returns without touching `options` or
// chunks. Only marked agent-loop requests touch the pending slot; unmarked
// auxiliary streams (compaction summaries, one-shot helpers) never clobber a
// main-loop capture that is already in flight.
function captureDshCacheStepRequest(
  options: GenerateOptions,
  deps: DshCacheStepDeps,
  runtime: DshRuntime,
): void {
  try {
    if (isDshStale(deps)) return;
    if (!isAgentLoopRequest(options)) return;
    const sessionId = typeof options.sessionId === "string" ? options.sessionId : null;
    if (sessionId === null || sessionId.length === 0) return;

    // Clear first on any marked request for this session so a purpose-tagged
    // stream, disabled/unavailable gate, or mid-capture failure can never leave
    // an older baseline behind for a later event to consume.
    const session = sessionRuntime(runtime, sessionId);
    session.cacheStepContext = null;
    if (options.purpose !== undefined) return;
    if (!deps.isBrainAvailable(sessionId) || !isEnabledForSession(deps, sessionId)) return;

    const messages: CacheBaselineMessage[] = [];
    if (typeof options.system === "string" && options.system.length > 0) {
      messages.push(cacheMessageFromParts("system", [{ type: "text", text: options.system }]));
    }
    if (Array.isArray(options.messages)) {
      for (const message of options.messages) {
        if (!isRecord(message)) continue;
        const role = typeof message.role === "string" ? message.role : "user";
        const content = Array.isArray(message.content) ? message.content : [];
        messages.push(cacheMessageFromParts(role, normalizeDshParts(content)));
      }
    }

    session.cacheStepContext = {
      modelKey: pairDshModelKey(options.provider, options.model),
      toolsSignature: hashCanonical(Array.isArray(options.tools) ? options.tools : []),
      messages,
    };
  } catch {
    // Observation never throws into `llm/stream`; pending was cleared above.
  }
}

async function emitDshCacheStep(
  rawSession: unknown,
  rawEvent: unknown,
  deps: DshCacheStepDeps,
  runtime: DshRuntime,
  writeReceipt: (sessionId: string, receipt: CacheStepReceipt) => Promise<void>,
): Promise<void> {
  if (!isRecord(rawSession) || typeof rawSession.id !== "string") return;
  const sessionId = rawSession.id;
  if (sessionId.length === 0 || !isRecord(rawEvent)) return;

  try {
    if (isDshStale(deps)) return;
    const session = sessionRuntime(runtime, sessionId);
    // Host `step()` settles each attempt as either `assistant/message` or
    // `assistant/attempt` (`live.settle` once), and retries rebuild and re-enter
    // `llm/stream`. `turn/end` closes a turn with no further `assistant/message`.
    // Clearing here prevents stale pending from pairing with an uncaptured
    // `assistant/message` (e.g. external `session.append` or waterfall veto).
    if (rawEvent.type === "assistant/attempt" || rawEvent.type === "turn/end") {
      session.cacheStepContext = null;
      return;
    }
    if (rawEvent.type !== "assistant/message" || !isRecord(rawEvent.data)) return;

    if (!deps.isBrainAvailable(sessionId) || !isEnabledForSession(deps, sessionId)) {
      session.cacheStepContext = null;
      return;
    }

    const seq = isSafeNonNegativeInteger(rawEvent.seq) ? rawEvent.seq : null;
    if (seq !== null && session.lastCacheStepSeq !== null && seq <= session.lastCacheStepSeq) {
      return;
    }

    // Consume once synchronously before any `await` (`session/event` listeners
    // are detached by the host store). A non-qualifying response consumes its
    // request baseline so a later event can never pair with it by accident.
    const pending = session.cacheStepContext;
    session.cacheStepContext = null;
    if (pending === null) return;

    const data = rawEvent.data;
    const message = isRecord(data.message) ? data.message : null;
    const usage = isRecord(data.usage) ? data.usage : null;
    const endedAtMs = rawEvent.time;
    if (
      message === null
      || typeof data.turn !== "number"
      || typeof data.step !== "number"
      || usage === null
      || typeof endedAtMs !== "number"
      || !Number.isFinite(endedAtMs)
      || endedAtMs < -MAX_EPOCH_MS
      || endedAtMs > MAX_EPOCH_MS
    ) {
      return;
    }
    const input = nonNegativeFiniteOrNull(usage.inputTokens);
    if (input === null) return;

    const source = isRecord(message.source) ? message.source : null;
    const modelKey = pairDshModelKey(source?.provider, source?.model) ?? pending.modelKey;
    const current = createCacheBaseline({
      endedAtMs,
      modelKey,
      toolsSignature: pending.toolsSignature,
      messages: pending.messages,
    });
    const comparison = compareCacheBaselines(session.lastCacheStepBaseline, current);
    const receipt: CacheStepReceipt = {
      kind: "cache-step",
      harness: "dsh",
      source: "live",
      sessionId,
      seq,
      at: new Date(endedAtMs).toISOString(),
      endedAtMs,
      modelKey,
      input,
      cacheRead: nonNegativeFiniteOrNull(usage.cacheReadTokens),
      cacheWrite: nonNegativeFiniteOrNull(usage.cacheWriteTokens),
      costUsd: null,
      cacheTtlMs: null,
      sameModel: comparison.sameModel,
      systemChanged: comparison.systemChanged,
      toolsChanged: comparison.toolsChanged,
      prefixCommonTokensEst: comparison.prefixCommonTokensEst,
      prefixTotalTokensEst: comparison.prefixTotalTokensEst,
      msSincePrevStep: comparison.msSincePrevStep,
    };
    if (!isCacheStepReceipt(receipt)) return;

    // Commit baseline and seq watermark synchronously BEFORE disk I/O: the next
    // agent step can finish and emit while this write is still in flight, and
    // must compare against this step rather than being regressed when an older
    // write resolves later. Non-updating skipped steps returned above without
    // touching `lastCacheStepBaseline`.
    session.lastCacheStepBaseline = current;
    if (seq !== null) {
      session.lastCacheStepSeq =
        session.lastCacheStepSeq === null ? seq : Math.max(session.lastCacheStepSeq, seq);
    }

    await writeReceipt(sessionId, receipt);
  } catch {
    sessionRuntime(runtime, sessionId).cacheStepContext = null;
  }
}

// Registers the observation-only `llm/stream` capture listener.
// context-management enablement and Brain availability are checked inside the
// hook before anything is stored.
export function registerDshCacheStepStream(
  context: Context,
  deps: DshCacheStepDeps,
  runtime: DshRuntime,
): void {
  context.on(
    "llm/stream",
    (
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>,
    ): AsyncIterable<StreamChunk> => {
      captureDshCacheStepRequest(options, deps, runtime);
      return next();
    },
  );
}

// Creates the per-generation emitter invoked by `registerSessionObservers` on
// `session/event`. Only `assistant/message` produces a receipt; `assistant/attempt`
// and `turn/end` only clear pending state. `dispatchSessionEvent` itself never
// calls it, keeping direct dispatch pure. Never rejects.
export function createDshCacheStepEmitter(
  deps: DshCacheStepDeps,
  runtime: DshRuntime,
): (rawSession: unknown, rawEvent: unknown) => Promise<void> {
  // Host `session/event` listeners are detached, so concurrent `mkdir` +
  // `appendFile` calls could otherwise land out of step order on disk. Only the
  // disk append is serialized (FIFO per emitter generation); baseline pairing
  // and in-memory comparison commits stay synchronous before enqueueing.
  let writeChain: Promise<void> = Promise.resolve();

  const writeReceipt = (sessionId: string, receipt: CacheStepReceipt): Promise<void> => {
    const task = writeChain.then(async (): Promise<void> => {
      try {
        const written = await appendReceipt(
          join(deps.stateDirectory, "context-log"),
          sessionId,
          receipt,
        );
        if (!written.ok && !isDshStale(deps)) {
          const session = sessionRuntime(runtime, sessionId);
          if (!session.cacheStepFailureReported) {
            // Dedicated per-session notice budget: never consumes the shared
            // `reportedReceiptFailures` slot used by trim/prune/compact/refusal.
            session.cacheStepFailureReported = true;
            await Promise.resolve(deps.reportReceiptFailure(sessionId, "cache-step")).catch(
              () => undefined,
            );
          }
        }
      } catch {
        // A failed receipt write never rejects the queue or the emitter.
      }
    });
    writeChain = task.catch(() => undefined);
    return writeChain;
  };

  return (rawSession: unknown, rawEvent: unknown): Promise<void> =>
    emitDshCacheStep(rawSession, rawEvent, deps, runtime, writeReceipt);
}
