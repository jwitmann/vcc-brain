import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type CacheBaselineMessage,
  cacheMessageFromParts,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  appendReceipt,
  type CacheStepReceipt,
  isCacheStepReceipt,
} from "@jwitmann/vcc-brain-core/context/receipts";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  type ContextManagementDeps,
  type ContextRuntime,
  isContextStale,
  sessionRuntime,
} from "./runtime.ts";

// Log-only `cache-step` live telemetry. Captures the primary-request baseline
// synchronously at Brain's `context` hook exit (after Brain trim replacements
// have been applied to `event.messages`), then pairs it once with the next
// matching `session.step.ended` on the completion-trigger stream. The baseline
// is hook-observed: OpenCode 2.7+ host normalization after the context hook
// (in-place tool updates and full Code Mode system-line replacement) is not
// visible here, so telemetry comparisons can differ from the final request on
// those configurations. Pure observation: nothing here reads or writes trigger
// state, estimator anchors, omission stores, or compaction requesters, and no
// failure path ever throws into the `context` hook or event consumer.

// Durable log timestamps are epoch ms; bound keeps `toISOString()` total.
const MAX_EPOCH_MS = 8_640_000_000_000_000;

// Host `cacheLifetime` (`compaction.ts`) falls back to `CACHE_LIFETIME` (5m)
// when `cache.ttl` is absent or malformed; the model's prompt cache keeps that
// provider lifetime even when the setting is unset. `cacheTtlMs` is `null` only
// when the catalog entry itself is unknown or unreachable.
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const CACHE_TTL_PATTERN = /^(\d+)(ms|s|m|h|d)$/;

const DURATION_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const MAX_CACHED_TTL_MODELS = 128;

type OpenCodeCacheStepContextInput = {
  readonly sessionID: string;
  readonly model: { readonly id: string; readonly providerID: string };
  readonly system: readonly unknown[];
  readonly messages: readonly { readonly role: string; readonly content: readonly unknown[] }[];
  readonly tools: unknown;
};

function pairOpenCodeModelKey(providerID: string, id: string): string | null {
  if (providerID.length === 0 || id.length === 0) {
    return null;
  }
  return id.startsWith(`${providerID}/`) ? id : `${providerID}/${id}`;
}

function openCodeToolsSignature(tools: unknown): string | null {
  if (!isRecord(tools)) {
    return null;
  }
  // `Object.fromEntries` creates an own property even for a `"__proto__"` tool
  // name, so `hashCanonical` (`Object.keys`) includes it in the hash.
  return hashCanonical(
    Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => [
        name,
        isRecord(definition)
          ? {
              description:
                typeof definition.description === "string" ? definition.description : null,
              input: definition.input === undefined ? null : definition.input,
            }
          : null,
      ]),
    ),
  );
}

function normalizeToolResult(id: string, name: string, result: Record<string, unknown>) {
  if (result.type === "content" && Array.isArray(result.value)) {
    const texts: string[] = [];
    for (const item of result.value) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        texts.push(item.text);
      } else if (isRecord(item) && item.type === "file") {
        texts.push("[file]");
      }
    }
    return {
      type: "tool-result",
      id,
      name,
      result: { type: "text", value: texts.join("\n\n") },
    };
  }
  return {
    type: "tool-result",
    id,
    name,
    result: {
      type: typeof result.type === "string" ? result.type : "text",
      value: result.value === undefined ? null : result.value,
    },
  };
}

function sha256Hex16OfBytesOrString(value: string | NodeJS.ArrayBufferView): string {
  const hash = createHash("sha256");
  if (typeof value === "string") {
    hash.update(value, "utf8");
  } else {
    hash.update(value);
  }
  return hash.digest("hex").slice(0, 16);
}

function mediaDataPlaceholder(data: unknown): string | null {
  if (typeof data === "string") {
    return `[media ${sha256Hex16OfBytesOrString(data)}]`;
  }
  if (ArrayBuffer.isView(data)) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return `[media ${sha256Hex16OfBytesOrString(bytes)}]`;
  }
  return null;
}

function mediaPlaceholderText(media: Record<string, unknown>): string {
  const source = isRecord(media.source) ? media.source : null;
  if (source !== null && (source.type === "base64" || source.type === "bytes")) {
    const dataPlaceholder = mediaDataPlaceholder(source.data);
    if (dataPlaceholder !== null) {
      return dataPlaceholder;
    }
  }
  if (source !== null && source.type === "url") {
    return `[media ${hashCanonical({ kind: "url", url: source.url ?? null }).slice(0, 16)}]`;
  }
  if (source !== null && source.type === "ref") {
    const refHash = hashCanonical({
      kind: "ref",
      provider: source.provider ?? null,
      id: source.id ?? null,
    });
    return `[media ${refHash.slice(0, 16)}]`;
  }
  return `[media ${hashCanonical({ kind: "media" }).slice(0, 16)}]`;
}

// Normalizes hook `ContentPart` shapes (`@opencode/ai` messages) into Core
// token-counter parts. Volatile fields (`cache`, `providerMetadata`/`native`,
// reasoning `encrypted` blobs, part `metadata`) are omitted from both token
// counts and signatures, matching the offline OpenCode harvester's part rules.
function normalizeOpenCodeContextParts(rawParts: readonly unknown[]): readonly unknown[] {
  const parts: unknown[] = [];
  for (const part of rawParts) {
    if (!isRecord(part)) {
      continue;
    }
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
      parts.push({ type: part.type, text: part.text });
    } else if (
      part.type === "tool-call"
      && typeof part.id === "string"
      && typeof part.name === "string"
    ) {
      parts.push({
        type: "tool-call",
        id: part.id,
        name: part.name,
        input: part.input === undefined ? null : part.input,
      });
    } else if (
      part.type === "tool-result"
      && typeof part.id === "string"
      && typeof part.name === "string"
      && isRecord(part.result)
    ) {
      parts.push(normalizeToolResult(part.id, part.name, part.result));
    } else if (part.type === "media" && isRecord(part.media)) {
      parts.push({ type: "text", text: mediaPlaceholderText(part.media) });
    } else if (part.type === "media") {
      // Flat `MediaPart` on hosts in the `@opencode/plugin` ^2.0.14 peer range
      // (`{ type: "media", mediaType, data }` without nested `media`).
      const flatPlaceholder = mediaDataPlaceholder(part.data);
      if (flatPlaceholder !== null) {
        parts.push({ type: "text", text: flatPlaceholder });
      }
    } else if (part.type === "compaction" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "compaction" && typeof part.encrypted === "string") {
      parts.push({
        type: "text",
        text: `[compaction ${sha256Hex16OfBytesOrString(part.encrypted)}]`,
      });
    } else if (part.type === "effort") {
      parts.push({
        type: "effort",
        effort: typeof part.effort === "string" ? part.effort : null,
        previous: typeof part.previous === "string" ? part.previous : null,
      });
    }
  }
  return parts;
}

// Synchronous capture run from Brain's `context` hook `finally` so every
// non-refusal return path (below threshold, zero-effect, fired, or committed)
// stores the post-trim hook-observed request baseline (pre-host-normalization).
// Never throws.
export function captureOpenCodeCacheStepContext(
  event: OpenCodeCacheStepContextInput,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): void {
  try {
    if (isContextStale(deps) || event.sessionID.length === 0) {
      return;
    }
    if (!deps.isBrainAvailable(event.sessionID)) {
      sessionRuntime(runtime, event.sessionID).cacheStepContext = null;
      return;
    }

    const systemBaselines: CacheBaselineMessage[] = [];
    for (const part of event.system) {
      if (
        isRecord(part)
        && part.type === "text"
        && typeof part.text === "string"
        && part.text.length > 0
      ) {
        systemBaselines.push(cacheMessageFromParts("system", [{ type: "text", text: part.text }]));
      }
    }
    const messageBaselines: CacheBaselineMessage[] = [];
    for (const message of event.messages) {
      const parts = normalizeOpenCodeContextParts(message.content);
      if (parts.length > 0) {
        messageBaselines.push(cacheMessageFromParts(message.role, parts));
      }
    }

    sessionRuntime(runtime, event.sessionID).cacheStepContext = {
      model: { id: event.model.id, providerID: event.model.providerID },
      modelKey: pairOpenCodeModelKey(event.model.providerID, event.model.id),
      toolsSignature: openCodeToolsSignature(event.tools),
      messages: [...systemBaselines, ...messageBaselines],
    };
  } catch {
    sessionRuntime(runtime, event.sessionID).cacheStepContext = null;
  }
}

function parseOpenCodeCacheTtlMs(ttl: unknown): number {
  if (typeof ttl !== "string") {
    return DEFAULT_CACHE_TTL_MS;
  }
  const match = CACHE_TTL_PATTERN.exec(ttl);
  if (match === null) {
    return DEFAULT_CACHE_TTL_MS;
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "";
  const multiplier = DURATION_UNIT_MS[unit];
  if (multiplier === undefined) {
    return DEFAULT_CACHE_TTL_MS;
  }
  const ms = amount * multiplier;
  return Number.isFinite(ms) ? ms : DEFAULT_CACHE_TTL_MS;
}

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readDurableSeq(raw: Record<string, unknown>): number | null {
  if (!isRecord(raw.durable)) {
    return null;
  }
  const seq = raw.durable.seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

function findCatalogEntry(
  data: readonly unknown[],
  model: { readonly id: string; readonly providerID: string },
): Record<string, unknown> | null {
  // Catalog `Model.Info.id` is bare model id on some hosts and `provider/id`
  // on others; accept `model.id`, the bare id, and `provider/bareId` so TTL
  // lookup works for either pairing of bare/prefixed `model.id` and `entry.id`.
  const bareId = model.id.startsWith(`${model.providerID}/`)
    ? model.id.slice(model.providerID.length + 1)
    : model.id;
  const fullId = `${model.providerID}/${bareId}`;
  for (const entry of data) {
    if (isRecord(entry) && (entry.id === model.id || entry.id === bareId || entry.id === fullId)) {
      return entry;
    }
  }
  return null;
}

// Creates the per-generation emitter called by `registerCompletionTrigger`
// after `dispatchEvent` for each event. Only `session.step.ended` produces a
// receipt, paired once with the session's latest captured outbound baseline.
export function createOpenCodeCacheStepEmitter(
  context: Context,
  deps: ContextManagementDeps,
  runtime: ContextRuntime,
): (raw: unknown) => Promise<void> {
  const cacheTtlByModel = new Map<string, number | null>();

  const resolveCacheTtlMs = async (model: {
    readonly id: string;
    readonly providerID: string;
  }): Promise<number | null> => {
    const key =
      pairOpenCodeModelKey(model.providerID, model.id) ?? `${model.providerID}/${model.id}`;
    const cached = cacheTtlByModel.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let resolved: number | null = null;
    try {
      const listed: unknown = await context.model.list();
      const data: readonly unknown[] =
        isRecord(listed) && Array.isArray(listed.data) ? listed.data : [];
      const entry = findCatalogEntry(data, model);
      if (entry !== null) {
        const settings = isRecord(entry.settings) ? entry.settings : null;
        const cache = settings !== null && isRecord(settings.cache) ? settings.cache : null;
        resolved = parseOpenCodeCacheTtlMs(cache?.ttl);
      }
    } catch {
      // Transient catalog failure: report `null` for this step and do not cache
      // it so the next step can retry. Resolved misses above are cached.
      return null;
    }
    if (cacheTtlByModel.size >= MAX_CACHED_TTL_MODELS) {
      cacheTtlByModel.clear();
    }
    cacheTtlByModel.set(key, resolved);
    return resolved;
  };

  return async (raw: unknown): Promise<void> => {
    try {
      if (!isRecord(raw) || raw.type !== "session.step.ended" || !isRecord(raw.data)) {
        return;
      }
      const data = raw.data;
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
      if (sessionID.length === 0 || isContextStale(deps)) {
        return;
      }
      if (!deps.isBrainAvailable(sessionID)) {
        sessionRuntime(runtime, sessionID).cacheStepContext = null;
        return;
      }

      const session = sessionRuntime(runtime, sessionID);
      const seq = readDurableSeq(raw);
      if (seq !== null && session.lastCacheStepSeq !== null && seq <= session.lastCacheStepSeq) {
        return;
      }

      // Consume once, synchronously before any `await`, so a later unrelated
      // step cannot pair with this request's baseline.
      const pending = session.cacheStepContext;
      session.cacheStepContext = null;
      if (pending === null) {
        return;
      }

      const endedAtMs = raw.created;
      if (
        typeof endedAtMs !== "number"
        || !Number.isFinite(endedAtMs)
        || endedAtMs < -MAX_EPOCH_MS
        || endedAtMs > MAX_EPOCH_MS
      ) {
        return;
      }
      const tokens = isRecord(data.tokens) ? data.tokens : null;
      const input = tokens === null ? null : nonNegativeFinite(tokens.input);
      if (input === null) {
        return;
      }
      const cacheCounters = tokens !== null && isRecord(tokens.cache) ? tokens.cache : null;
      const cacheRead = cacheCounters === null ? null : nonNegativeFinite(cacheCounters.read);
      const cacheWrite = cacheCounters === null ? null : nonNegativeFinite(cacheCounters.write);
      const costUsd = nonNegativeFinite(data.cost);

      const cacheTtlMs = await resolveCacheTtlMs(pending.model);
      if (isContextStale(deps) || !deps.isBrainAvailable(sessionID)) {
        return;
      }
      if (seq !== null && session.lastCacheStepSeq !== null && seq <= session.lastCacheStepSeq) {
        return;
      }

      const current = createCacheBaseline({
        endedAtMs,
        modelKey: pending.modelKey,
        toolsSignature: pending.toolsSignature,
        messages: pending.messages,
      });
      const comparison = compareCacheBaselines(session.lastCacheStepBaseline, current);
      const receipt: CacheStepReceipt = {
        kind: "cache-step",
        harness: "opencode",
        source: "live",
        sessionId: sessionID,
        seq,
        at: new Date(endedAtMs).toISOString(),
        endedAtMs,
        modelKey: pending.modelKey,
        input,
        cacheRead,
        cacheWrite,
        costUsd,
        sameModel: comparison.sameModel,
        systemChanged: comparison.systemChanged,
        toolsChanged: comparison.toolsChanged,
        prefixCommonTokensEst: comparison.prefixCommonTokensEst,
        prefixTotalTokensEst: comparison.prefixTotalTokensEst,
        msSincePrevStep: comparison.msSincePrevStep,
        cacheTtlMs,
      };
      if (!isCacheStepReceipt(receipt)) {
        return;
      }

      const written = await appendReceipt(
        join(deps.stateDirectory, "context-log"),
        sessionID,
        receipt,
      );
      if (written.ok) {
        // Receipt is on disk, so it is now the previous recorded step even if
        // a reload landed during the write.
        session.lastCacheStepBaseline = current;
        if (seq !== null) {
          session.lastCacheStepSeq =
            session.lastCacheStepSeq === null ? seq : Math.max(session.lastCacheStepSeq, seq);
        }
        return;
      }
      // Keep failure reporting off `reportedReceiptFailures` so a telemetry
      // write error never consumes trim/compact/refusal's session notice slot.
      if (!isContextStale(deps) && !session.cacheStepFailureReported) {
        session.cacheStepFailureReported = true;
        void Promise.resolve(deps.reportReceiptFailure(sessionID, "cache-step")).catch(
          () => undefined,
        );
      }
    } catch {
      // Observation-only: never throw into the event stream or decision paths.
    }
  };
}
