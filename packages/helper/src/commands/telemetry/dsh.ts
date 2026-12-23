import {
  type CacheBaseline,
  type CacheBaselineMessage,
  cacheMessageFromParts,
  canonicalJson,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import type { CacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { Data, Effect, FileSystem } from "effect";

import { listFiles } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import { decodeZstdFrames } from "../recall-cross/dsh.ts";

// Offline DSH session harvester (read-only). Reads `session.v4.jsonl.zstd`
// logs under a sessions root and reconstructs each completed agent step's
// outbound surface through DSH's surface fold rules (`surfaceOp` append and
// replace over the five message-producing types, plus the one pure message
// projection `image/offload` and DSH's `deriveEventMessage` content rules).
// Applies derivation rules, not write-time admission validators, so older
// valid v4 logs still harvest. All-or-nothing per file: structural surface
// or projection violations skip the file loudly (`filesSkipped`), never
// emitting partial prefixes. Brain's DSH pruning runs through host
// `pruneSession` durable `tool/result` replacements, so harvested surfaces
// include it automatically. Receipts carry only counts, canonical hashes,
// and model ids — never message text or filesystem paths.

const SESSION_LOG_NAME = "session.v4.jsonl.zstd";
const SESSION_FORMAT_VERSION = 4;
export const MAX_EPOCH_MS = 8_640_000_000_000_000;
const SURFACE_TYPES: ReadonlySet<string> = new Set([
  "system/message",
  "developer/message",
  "user/message",
  "assistant/message",
  "tool/result",
]);

export type DshHarvestFailureReason =
  | "no-header"
  | "unsupported-version"
  | "no-zstd-frames"
  | "undecodable"
  | "invalid-surface"
  | "invalid-projection";

export class DshHarvestError extends Data.TaggedError("DshHarvestError")<{
  readonly file: string;
  readonly reason: DshHarvestFailureReason;
}> {}

export type DshFileHarvest = {
  readonly receipts: readonly CacheStepReceipt[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
};

export type DshHarvestFileSkip = {
  readonly file: string;
  readonly reason: string;
};

export type DshHarvestSummary = {
  readonly receipts: readonly CacheStepReceipt[];
  readonly filesRead: number;
  readonly filesSkipped: readonly DshHarvestFileSkip[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
};

type ExtractResult = {
  readonly receipts: readonly CacheStepReceipt[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
  readonly errorReason: DshHarvestFailureReason | null;
};

type CollectedEvent = {
  readonly seq: number;
  readonly type: string;
  readonly time: number | null;
  readonly raw: Record<string, unknown>;
};

type SurfaceDerivation =
  | { readonly ok: true; readonly message: Record<string, unknown> | null }
  | { readonly ok: false };

type ProjectionResult =
  | { readonly ok: true; readonly updates: ReadonlyMap<number, Record<string, unknown>> }
  | { readonly ok: false };

function failExtract(reason: DshHarvestFailureReason, corruptLines: number): ExtractResult {
  return { receipts: [], stepsSkipped: 0, corruptLines, errorReason: reason };
}

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function pairModelKey(provider: unknown, model: unknown): string | null {
  return typeof provider === "string"
    && provider !== ""
    && typeof model === "string"
    && model !== ""
    ? `${provider}/${model}`
    : null;
}

// Normalize DSH content blocks to Core token-counter parts (Core counts
// `text`/`reasoning` `.text` and `tool-call` `.input`). Images, files,
// tool-change blocks, and unknown blocks become deterministic local text
// placeholders for local `Est` counting and canonical signatures.
function normalizeDshParts(content: readonly unknown[]): readonly unknown[] {
  return content.map(block => {
    if (!isRecord(block)) return { type: "text", text: canonicalJson(block) };
    if ((block.type === "text" || block.type === "reasoning") && typeof block.text === "string") {
      return { type: block.type, text: block.text };
    }
    if (block.type === "tool-call") {
      return {
        type: "tool-call",
        id: typeof block.id === "string" ? block.id : "",
        name: typeof block.name === "string" ? block.name : "",
        input:
          typeof block.arguments === "string" ? block.arguments : canonicalJson(block.arguments),
      };
    }
    if (block.type === "image" && isRecord(block.attachment)) {
      const id =
        typeof block.attachment.attachmentId === "string" ? block.attachment.attachmentId : "";
      const bytes = nonNegativeFiniteOrNull(block.attachment.bytes) ?? 0;
      const offloaded = block.offloaded === true ? " offloaded" : "";
      return { type: "text", text: `[image id=${id} bytes=${bytes}${offloaded}]` };
    }
    if (block.type === "file" && isRecord(block.attachment)) {
      const name = typeof block.attachment.name === "string" ? block.attachment.name : "";
      const id =
        typeof block.attachment.attachmentId === "string" ? block.attachment.attachmentId : "";
      const bytes = nonNegativeFiniteOrNull(block.attachment.bytes) ?? 0;
      return { type: "text", text: `[file name=${canonicalJson(name)} bytes=${bytes} id=${id}]` };
    }
    return { type: "text", text: canonicalJson(block) };
  });
}

function baselineMessageFor(message: Record<string, unknown>): CacheBaselineMessage {
  const role = typeof message.role === "string" ? message.role : "user";
  const content = Array.isArray(message.content) ? message.content : [];
  return cacheMessageFromParts(role, normalizeDshParts(content));
}

// Mirrors DSH `deriveEventMessage`: `user/message` projects `data` itself;
// `system`/`developer`/`assistant` project `data.message` or null when
// `content` is empty; `tool/result` projects `data.message` unconditionally;
// projected messages (`image/offload`) override original event content.
function deriveSurfaceMessage(
  type: string,
  data: Record<string, unknown> | null,
  projected: Record<string, unknown> | undefined,
): SurfaceDerivation {
  if (projected !== undefined) return { ok: true, message: projected };
  if (data === null) return { ok: false };
  if (type === "user/message") {
    return Array.isArray(data.content) ? { ok: true, message: data } : { ok: false };
  }
  const message = data.message;
  if (!isRecord(message) || !Array.isArray(message.content)) return { ok: false };
  if (type !== "tool/result" && message.content.length === 0) return { ok: true, message: null };
  return { ok: true, message };
}

// Mirrors `imageOffloadProjection.project` and `offloadMessageImages`:
// atomic validation of every target before producing any update, marking
// selected image occurrences `offloaded: true` without changing identity or
// surface membership. Returns `{ ok: false }` on any invalid decision.
function applyImageOffload(
  raw: Record<string, unknown>,
  nodes: readonly number[],
  projectedMessages: ReadonlyMap<number, Record<string, unknown>>,
  bySeq: ReadonlyMap<number, CollectedEvent>,
): ProjectionResult {
  const data = isRecord(raw.data) ? raw.data : null;
  if (data === null || !Array.isArray(data.targets) || data.targets.length === 0) {
    return { ok: false };
  }
  const updates = new Map<number, Record<string, unknown>>();
  for (const target of data.targets) {
    if (
      !isRecord(target)
      || !isSafeNonNegativeInteger(target.seq)
      || !Array.isArray(target.imageIndexes)
      || target.imageIndexes.length === 0
    ) {
      return { ok: false };
    }
    const targetSeq = target.seq;
    const indexes = target.imageIndexes;
    if (updates.has(targetSeq) || !nodes.includes(targetSeq)) return { ok: false };
    let previousIndex = -1;
    for (const index of indexes) {
      if (!isSafeNonNegativeInteger(index) || index <= previousIndex) return { ok: false };
      previousIndex = index;
    }

    const source = bySeq.get(targetSeq);
    if (source === undefined || (source.type !== "user/message" && source.type !== "tool/result")) {
      return { ok: false };
    }
    let message = projectedMessages.get(targetSeq);
    if (message === undefined) {
      const candidate =
        source.type === "user/message"
          ? isRecord(source.raw.data)
            ? source.raw.data
            : null
          : isRecord(source.raw.data) && isRecord(source.raw.data.message)
            ? source.raw.data.message
            : null;
      if (candidate === null) return { ok: false };
      message = candidate;
    }
    const content = message.content;
    if (!Array.isArray(content)) return { ok: false };

    const nextContent: unknown[] = [];
    let imageIndex = 0;
    let selected = 0;
    for (const block of content) {
      if (!isRecord(block) || block.type !== "image") {
        nextContent.push(block);
        continue;
      }
      if (indexes[selected] === imageIndex) {
        if (block.offloaded === true) return { ok: false };
        nextContent.push({ ...block, offloaded: true });
        selected += 1;
      } else {
        nextContent.push(block);
      }
      imageIndex += 1;
    }
    if (selected !== indexes.length) return { ok: false };
    updates.set(targetSeq, { ...message, content: nextContent });
  }
  return { ok: true, updates };
}

function extractDshFileText(text: string): ExtractResult {
  let sessionId: string | null = null;
  let corruptLines = 0;
  const collected: CollectedEvent[] = [];
  const seenSeqs = new Set<number>();

  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      corruptLines += 1;
      continue;
    }
    if (!isRecord(parsed)) {
      corruptLines += 1;
      continue;
    }
    const type = typeof parsed.type === "string" ? parsed.type : null;
    if (type === "session") {
      if (parsed.version !== SESSION_FORMAT_VERSION) {
        return failExtract("unsupported-version", corruptLines);
      }
      if (sessionId === null && typeof parsed.id === "string" && parsed.id !== "") {
        sessionId = parsed.id;
      }
      continue;
    }
    if (type === null) continue;
    if (!isSafeNonNegativeInteger(parsed.seq)) {
      corruptLines += 1;
      continue;
    }
    if (seenSeqs.has(parsed.seq)) return failExtract("invalid-surface", corruptLines);
    seenSeqs.add(parsed.seq);
    collected.push({
      seq: parsed.seq,
      type,
      time: typeof parsed.time === "number" && Number.isFinite(parsed.time) ? parsed.time : null,
      raw: parsed,
    });
  }

  if (sessionId === null) return failExtract("no-header", corruptLines);
  const resolvedSessionId = sessionId;
  const events = [...collected].sort((left, right) => left.seq - right.seq);

  const nodes: number[] = [];
  const nodeBaselines: Array<CacheBaselineMessage | null> = [];
  const projectedMessages = new Map<number, Record<string, unknown>>();
  const bySeq = new Map<number, CollectedEvent>();
  let lastHeaderSeen = false;
  let lastToolsSignature: string | null = null;
  let lastHeaderModelKey: string | null = null;
  let lastContextModelKey: string | null = null;
  let previousBaseline: CacheBaseline | null = null;
  const receipts: CacheStepReceipt[] = [];
  let stepsSkipped = 0;

  for (const event of events) {
    const { seq, type, raw, time } = event;
    const data = isRecord(raw.data) ? raw.data : null;

    if (type === "image/offload") {
      if (raw.surfaceOp !== undefined && raw.ignorable !== true) {
        return failExtract("invalid-surface", corruptLines);
      }
      const projection = applyImageOffload(raw, nodes, projectedMessages, bySeq);
      if (!projection.ok) return failExtract("invalid-projection", corruptLines);
      for (const [targetSeq, message] of projection.updates) {
        projectedMessages.set(targetSeq, message);
        const at = nodes.indexOf(targetSeq);
        if (at !== -1) {
          nodeBaselines[at] = baselineMessageFor(message);
        }
      }
    } else if (SURFACE_TYPES.has(type)) {
      // Compute step baseline from the surface BEFORE folding this step's own
      // `assistant/message` response into the surface — `deriveMessages()`
      // sent to the provider excluded the response being produced.
      if (type === "assistant/message") {
        const message = data !== null && isRecord(data.message) ? data.message : null;
        const usage = data !== null && isRecord(data.usage) ? data.usage : null;
        const inputTokens = usage === null ? null : nonNegativeFiniteOrNull(usage.inputTokens);
        if (
          data === null
          || message === null
          || typeof data.turn !== "number"
          || typeof data.step !== "number"
          || inputTokens === null
          || time === null
          || time < -MAX_EPOCH_MS
          || time > MAX_EPOCH_MS
        ) {
          stepsSkipped += 1;
        } else {
          const messages = nodeBaselines.filter(
            (entry): entry is CacheBaselineMessage => entry !== null,
          );
          const source = isRecord(message.source) ? message.source : null;
          const modelKey =
            pairModelKey(source?.provider, source?.model)
            ?? lastHeaderModelKey
            ?? lastContextModelKey;
          const baseline = createCacheBaseline({
            endedAtMs: time,
            modelKey,
            toolsSignature: lastHeaderSeen ? lastToolsSignature : null,
            messages,
          });
          const comparison = compareCacheBaselines(previousBaseline, baseline);
          receipts.push({
            kind: "cache-step",
            harness: "dsh",
            source: "history",
            sessionId: resolvedSessionId,
            seq,
            at: new Date(time).toISOString(),
            endedAtMs: time,
            modelKey: baseline.modelKey,
            input: inputTokens,
            cacheRead: nonNegativeFiniteOrNull(usage?.cacheReadTokens),
            cacheWrite: nonNegativeFiniteOrNull(usage?.cacheWriteTokens),
            costUsd: null,
            cacheTtlMs: null,
            sameModel: comparison.sameModel,
            systemChanged: comparison.systemChanged,
            toolsChanged: comparison.toolsChanged,
            prefixCommonTokensEst: comparison.prefixCommonTokensEst,
            prefixTotalTokensEst: comparison.prefixTotalTokensEst,
            msSincePrevStep: comparison.msSincePrevStep,
          });
          previousBaseline = baseline;
        }
      }

      const op = raw.surfaceOp;
      if (op === "append") {
        const derived = deriveSurfaceMessage(type, data, projectedMessages.get(seq));
        if (!derived.ok) return failExtract("invalid-surface", corruptLines);
        nodes.push(seq);
        nodeBaselines.push(derived.message === null ? null : baselineMessageFor(derived.message));
      } else if (
        isRecord(op)
        && op.op === "replace"
        && isSafeNonNegativeInteger(op.startSeq)
        && isSafeNonNegativeInteger(op.endSeq)
        && op.startSeq < seq
        && op.endSeq < seq
      ) {
        const startIndex = nodes.indexOf(op.startSeq);
        const endIndex = nodes.indexOf(op.endSeq);
        if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
          return failExtract("invalid-surface", corruptLines);
        }
        const derived = deriveSurfaceMessage(type, data, projectedMessages.get(seq));
        if (!derived.ok) return failExtract("invalid-surface", corruptLines);
        const count = endIndex - startIndex + 1;
        nodes.splice(startIndex, count, seq);
        nodeBaselines.splice(
          startIndex,
          count,
          derived.message === null ? null : baselineMessageFor(derived.message),
        );
      } else {
        return failExtract("invalid-surface", corruptLines);
      }
    } else {
      if (raw.surfaceOp !== undefined && raw.ignorable !== true) {
        return failExtract("invalid-surface", corruptLines);
      }
      if (type === "request/header" && data !== null && isRecord(data.header)) {
        lastHeaderSeen = true;
        // `buildRequest` omits `tools` only when the tool list is empty.
        lastToolsSignature = hashCanonical(
          Array.isArray(data.header.tools) ? data.header.tools : [],
        );
        const config = isRecord(data.header.config) ? data.header.config : null;
        lastHeaderModelKey = config === null ? null : pairModelKey(config.provider, config.model);
      } else if (type === "request/context" && data !== null) {
        lastContextModelKey = pairModelKey(data.provider, data.model);
      }
    }
    bySeq.set(seq, event);
  }

  return { receipts, stepsSkipped, corruptLines, errorReason: null };
}

export const harvestDshFile = Effect.fn("harvestDshFile")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFile(file);
  const { text, frames, decoded, corrupt } = decodeZstdFrames(raw);
  if (frames === 0) {
    return yield* new DshHarvestError({ file, reason: "no-zstd-frames" });
  }
  if (decoded === 0 || corrupt || decoded < frames) {
    return yield* new DshHarvestError({ file, reason: "undecodable" });
  }

  const extracted = extractDshFileText(text);
  if (extracted.errorReason !== null) {
    return yield* new DshHarvestError({ file, reason: extracted.errorReason });
  }
  return {
    receipts: extracted.receipts,
    stepsSkipped: extracted.stepsSkipped,
    corruptLines: extracted.corruptLines,
  } satisfies DshFileHarvest;
});

export const harvestDshSessions = Effect.fn("harvestDshSessions")(function* (root: string) {
  const files = (yield* listFiles(root)).filter(entry =>
    entry.relativePath.endsWith(`/${SESSION_LOG_NAME}`),
  );
  const receipts: CacheStepReceipt[] = [];
  const filesSkipped: DshHarvestFileSkip[] = [];
  let filesRead = 0;
  let stepsSkipped = 0;
  let corruptLines = 0;

  for (const entry of files) {
    const result = yield* Effect.result(harvestDshFile(entry.path));
    if (result._tag === "Failure") {
      const failure = result.failure;
      filesSkipped.push({
        file: entry.path,
        reason: failure instanceof DshHarvestError ? failure.reason : String(failure),
      });
      continue;
    }
    filesRead += 1;
    receipts.push(...result.success.receipts);
    stepsSkipped += result.success.stepsSkipped;
    corruptLines += result.success.corruptLines;
  }

  return {
    receipts,
    filesRead,
    filesSkipped,
    stepsSkipped,
    corruptLines,
  } satisfies DshHarvestSummary;
});
