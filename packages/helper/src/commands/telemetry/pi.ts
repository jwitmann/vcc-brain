import { Buffer } from "node:buffer";

import {
  type CacheBaseline,
  type CacheBaselineMessage,
  cacheMessageFromParts,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import type { CacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { Data, Effect, FileSystem } from "effect";

import { listFiles } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import { MAX_EPOCH_MS, nonNegativeFiniteOrNull, pairModelKey } from "./dsh.ts";

// Offline Pi session harvester (read-only). Reads v3 JSONL session files
// (`session` header `{type:"session", version:3, id, ...}`) under a sessions
// root and reconstructs steps along Pi's active root-to-leaf branch using
// Pi's own `SessionManager` projection rules (`buildSessionPath`,
// `buildContextEntries` latest-compaction + `firstKeptEntryId` retention with
// pre-compaction system messages omitted, `projectContextEntry` context_edit
// replacement rules from `context_edit` entries in `contextEntries`, and
// `convertToLlm` role mapping with exact compaction/branch summary wrappers,
// `bashExecution` text rendering, and `getCurrentTools` tool replay).
// Step baselines are computed before folding the current assistant response
// on the path. Pi entries carry hex string ids, so receipt `seq` is null.
// Assistant messages on abandoned side branches or with `error`/`aborted`
// stop reasons (or missing usage/timestamp) are counted in `stepsSkipped`, so
// `receipts.length + stepsSkipped` equals valid assistant message entries.
// System baselines count `getSystemMessageText` tokens (content plus section
// texts) and hash `sections`/`toolsAdded`/`toolsRemoved` state for signatures.
// `toolsSignature` hashes resolved `getCurrentTools` declarations, so
// `toolsChanged` is false on first step and a boolean after. Receipts contain
// only counts, canonical hashes, `sessionId`, and `modelKey` — never text.

const PI_SESSION_FORMAT_VERSION = 3;
const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const BRANCH_SUMMARY_PREFIX =
  "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
const BRANCH_SUMMARY_SUFFIX = "</summary>";

type PiHarvestFailureReason = "no-header" | "unsupported-version";

export class PiHarvestError extends Data.TaggedError("PiHarvestError")<{
  readonly file: string;
  readonly reason: PiHarvestFailureReason;
}> {}

type PiFileHarvest = {
  readonly sessionId: string;
  readonly receipts: readonly CacheStepReceipt[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
};

type PiHarvestSummary = {
  readonly receipts: readonly CacheStepReceipt[];
  readonly filesRead: number;
  readonly filesSkipped: readonly { readonly file: string; readonly reason: string }[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
  readonly duplicateSessionsSkipped: number;
};

type ExtractResult = {
  readonly sessionId: string | null;
  readonly receipts: readonly CacheStepReceipt[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
  readonly errorReason: PiHarvestFailureReason | null;
};

type ProjectedEntry = {
  readonly baselines: readonly CacheBaselineMessage[];
  readonly systemMessages: readonly Record<string, unknown>[];
};

type ProjectionCacheEntry = ProjectedEntry & {
  readonly edit: Record<string, unknown> | undefined;
};

function failExtract(reason: PiHarvestFailureReason, corruptLines: number): ExtractResult {
  return { sessionId: null, receipts: [], stepsSkipped: 0, corruptLines, errorReason: reason };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Join text blocks of a toolResult content value into the result text string
// consumed by Core's `tool-result` part extractor.
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("\n\n");
}

// Port of `pi-ai` `contentText` (text blocks joined by newline).
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("\n");
}

// Port of `pi-ai` `getSystemMessageText` for system message token counting:
// content text plus non-null section texts, non-empty parts joined by blank line.
function systemMessageText(message: Record<string, unknown>): string {
  const parts: string[] = [];
  const text = contentText(message.content);
  if (text.length > 0) parts.push(text);
  if (isRecord(message.sections)) {
    for (const value of Object.values(message.sections)) {
      if (typeof value === "string" && value.length > 0) parts.push(value);
    }
  }
  return parts.join("\n\n");
}

function bashTruncationNote(message: Record<string, unknown>): string {
  if (isNonEmptyString(message.fullOutputPath)) {
    return `Output truncated. Full output: ${message.fullOutputPath}`;
  }
  if (isNonEmptyString(message.fullOutputError)) {
    return `Output truncated. Could not save the full output: ${message.fullOutputError}`;
  }
  return "Output truncated";
}

// Port of Pi `bashExecutionToText` (`messages.js`).
function bashExecutionToText(message: Record<string, unknown>): string {
  const command = typeof message.command === "string" ? message.command : "";
  const output = typeof message.output === "string" ? message.output : "";
  const pieces: string[] = [
    `Ran \`${command}\`\n`,
    output !== "" ? `\`\`\`\n${output}\n\`\`\`` : "(no output)",
  ];
  if (message.cancelled === true) {
    pieces.push("\n\n(command cancelled)");
  } else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
    pieces.push(`\n\nCommand exited with code ${message.exitCode}`);
  }
  if (message.truncated === true) {
    pieces.push(`\n\n[${bashTruncationNote(message)}]`);
  }
  return pieces.join("");
}

// Port of `pi-ai` `getCurrentTools` over projected system messages in order,
// hashed canonically so declaration key order never changes the signature.
function currentToolsSignature(systemMessages: readonly Record<string, unknown>[]): string {
  const tools = new Map<string, unknown>();
  for (const message of systemMessages) {
    if (Array.isArray(message.toolsRemoved)) {
      for (const removed of message.toolsRemoved) {
        if (isRecord(removed) && typeof removed.name === "string") tools.delete(removed.name);
      }
    }
    if (Array.isArray(message.toolsAdded)) {
      for (const added of message.toolsAdded) {
        if (isRecord(added) && typeof added.name === "string") tools.set(added.name, added);
      }
    }
  }
  return hashCanonical([...tools.values()]);
}

// Normalize Pi content blocks to Core token-counter parts. `textSignature`
// and `thinkingSignature` fields are intentionally omitted; image blocks
// become short deterministic hash placeholders rather than base64 tokens.
function normalizePiBlocks(content: unknown): readonly unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const parts: unknown[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      parts.push({ type: "reasoning", text: block.thinking });
    } else if (block.type === "toolCall") {
      parts.push({
        type: "tool-call",
        id: typeof block.id === "string" ? block.id : "",
        name: typeof block.name === "string" ? block.name : "",
        input: block.arguments === undefined ? null : block.arguments,
      });
    } else if (block.type === "image") {
      parts.push({
        type: "text",
        text: `[image ${hashCanonical({ data: block.data, mimeType: block.mimeType }).slice(0, 16)}]`,
      });
    }
  }
  return parts;
}

// Port of Pi `sessionEntryToContextMessages` returning plain message-shaped
// records (roles/content preserved for `projectContextEntry` then `convertToLlm`).
function piEntryMessages(entry: Record<string, unknown>): Record<string, unknown>[] {
  const type = entry.type;
  if (type === "message") {
    const message = isRecord(entry.message) ? entry.message : null;
    if (message === null || typeof message.role !== "string") return [];
    const content = message.content;
    if (message.role === "system" && (content === null || content === undefined)) {
      return [{ ...message, content: "" }];
    }
    if (
      (message.role === "user" || message.role === "assistant" || message.role === "toolResult")
      && (content === null || content === undefined)
    ) {
      return [{ ...message, content: [] }];
    }
    return [message];
  }
  if (type === "custom_message") {
    return [{ role: "custom", content: entry.content ?? [] }];
  }
  if (type === "branch_summary" && typeof entry.summary === "string" && entry.summary !== "") {
    return [{ role: "branchSummary", summary: entry.summary }];
  }
  if (type === "compaction") {
    const summary = typeof entry.summary === "string" ? entry.summary : "";
    const summaryMessage: Record<string, unknown> = { role: "compactionSummary", summary };
    if (isRecord(entry.systemMessage)) {
      const systemContent = entry.systemMessage.content;
      const systemMessage: Record<string, unknown> =
        systemContent === null || systemContent === undefined
          ? { ...entry.systemMessage, content: "" }
          : entry.systemMessage;
      return [systemMessage, summaryMessage];
    }
    return [summaryMessage];
  }
  return [];
}

// Port of Pi `projectContextEntry`: replacement null omits all messages of
// the target entry; non-null replacement replaces content only on user,
// assistant, toolResult, and custom roles (string content on assistant or
// toolResult becomes a single text part); system and summary roles unchanged.
function projectEntryMessages(
  entry: Record<string, unknown>,
  edit: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  const messages = piEntryMessages(entry);
  if (edit === undefined) return messages;
  const replacement = edit.replacement;
  if (replacement === null) return [];
  if (!isRecord(replacement)) return messages;
  return messages.map(message => {
    const role = message.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "custom") {
      return message;
    }
    const content =
      (role === "assistant" || role === "toolResult") && typeof replacement.content === "string"
        ? [{ type: "text", text: replacement.content }]
        : replacement.content;
    return { ...message, content };
  });
}

// Maps projected Pi messages to `CacheBaselineMessage` records: `system`
// entries count `getSystemMessageText` tokens and also carry a non-text
// `system-state` part (`sections`, `toolsAdded`, `toolsRemoved`) that hashes
// into `signature` with zero counted tokens; `convertToLlm` role mappings
// (`custom`/`branchSummary`/`compactionSummary` -> `user`, non-excluded
// `bashExecution` -> rendered `user` text, core roles pass through, other
// roles skipped) use `cacheMessageFromParts`.
function toBaselines(
  projectedMessages: readonly Record<string, unknown>[],
): CacheBaselineMessage[] {
  const baselines: CacheBaselineMessage[] = [];
  for (const message of projectedMessages) {
    const role = message.role;
    if (role === "system") {
      baselines.push(
        cacheMessageFromParts("system", [
          { type: "text", text: systemMessageText(message) },
          {
            type: "system-state",
            sections: isRecord(message.sections) ? message.sections : null,
            toolsAdded: Array.isArray(message.toolsAdded) ? message.toolsAdded : null,
            toolsRemoved: Array.isArray(message.toolsRemoved) ? message.toolsRemoved : null,
          },
        ]),
      );
    } else if (role === "user" || role === "assistant") {
      baselines.push(cacheMessageFromParts(role, normalizePiBlocks(message.content)));
    } else if (role === "toolResult") {
      const parts = [
        {
          type: "tool-result",
          id: typeof message.toolCallId === "string" ? message.toolCallId : "",
          name: typeof message.toolName === "string" ? message.toolName : "",
          result: { type: "text", value: toolResultText(message.content) },
        },
      ];
      baselines.push(cacheMessageFromParts("toolResult", parts));
    } else if (role === "bashExecution") {
      if (message.excludeFromContext === true) continue;
      baselines.push(
        cacheMessageFromParts("user", [{ type: "text", text: bashExecutionToText(message) }]),
      );
    } else if (role === "custom") {
      const content =
        typeof message.content === "string"
          ? [{ type: "text", text: message.content }]
          : message.content;
      baselines.push(cacheMessageFromParts("user", normalizePiBlocks(content)));
    } else if (role === "branchSummary") {
      const summary = typeof message.summary === "string" ? message.summary : "";
      baselines.push(
        cacheMessageFromParts("user", [
          { type: "text", text: `${BRANCH_SUMMARY_PREFIX}${summary}${BRANCH_SUMMARY_SUFFIX}` },
        ]),
      );
    } else if (role === "compactionSummary") {
      const summary = typeof message.summary === "string" ? message.summary : "";
      baselines.push(
        cacheMessageFromParts("user", [
          {
            type: "text",
            text: `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTION_SUMMARY_SUFFIX}`,
          },
        ]),
      );
    }
  }
  return baselines;
}

// Port of Pi `buildContextEntries` over an already-ordered root-to-leaf path.
function computeContextEntries(
  pathEntries: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  let compaction: Record<string, unknown> | null = null;
  for (const entry of pathEntries) {
    if (entry.type === "compaction") compaction = entry;
  }
  if (compaction === null) return [...pathEntries];

  const compactionIndex = pathEntries.findIndex(entry => entry.id === compaction.id);
  if (compactionIndex < 0) return [...pathEntries];

  const contextEntries: Record<string, unknown>[] = [compaction];
  let foundFirstKept = false;
  for (let index = 0; index < compactionIndex; index++) {
    const entry = pathEntries[index];
    if (entry === undefined) continue;
    if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
    const isSystemMessage =
      entry.type === "message" && isRecord(entry.message) && entry.message.role === "system";
    if (foundFirstKept && !isSystemMessage) contextEntries.push(entry);
  }
  for (let index = compactionIndex + 1; index < pathEntries.length; index++) {
    const entry = pathEntries[index];
    if (entry !== undefined) contextEntries.push(entry);
  }
  return contextEntries;
}

// Port of Pi `buildSessionPath` from the last non-header entry (`leafId` set
// to every non-header entry in `SessionManager._buildIndex`), with a visited
// set guarding against malformed `parentId` cycles.
function buildActivePath(entries: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (isNonEmptyString(entry.id)) byId.set(entry.id, entry);
  }
  const leaf = entries[entries.length - 1];
  if (leaf === undefined) return [];

  const path: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let current: Record<string, unknown> | undefined = leaf;
  while (current !== undefined && isNonEmptyString(current.id) && !visited.has(current.id)) {
    visited.add(current.id);
    path.push(current);
    const parentId: unknown = current.parentId;
    current = isNonEmptyString(parentId) ? byId.get(parentId) : undefined;
  }
  path.reverse();
  return path;
}

function projectMessages(projected: readonly Record<string, unknown>[]): ProjectedEntry {
  return {
    baselines: toBaselines(projected),
    systemMessages: projected.filter(message => message.role === "system"),
  };
}

function projectedForEntry(
  entry: Record<string, unknown>,
  index: number,
  edit: Record<string, unknown> | undefined,
  cache: Map<Record<string, unknown>, ProjectionCacheEntry>,
): ProjectedEntry {
  // Only the compaction at index 0 contributes a summary (`buildSessionProjection`).
  if (entry.type === "compaction") {
    if (index !== 0) return { baselines: [], systemMessages: [] };
    return projectMessages(projectEntryMessages(entry, edit));
  }
  const cached = cache.get(entry);
  if (cached !== undefined && cached.edit === edit) return cached;
  const projected = projectMessages(projectEntryMessages(entry, edit));
  cache.set(entry, { edit, ...projected });
  return projected;
}

function extractPiFileText(text: string): ExtractResult {
  let sessionId: string | null = null;
  let corruptLines = 0;
  let totalAssistantEntries = 0;
  const entries: Record<string, unknown>[] = [];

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
      if (parsed.version !== PI_SESSION_FORMAT_VERSION) {
        return failExtract("unsupported-version", corruptLines);
      }
      if (sessionId === null && isNonEmptyString(parsed.id)) sessionId = parsed.id;
      continue;
    }
    if (type === null) continue;
    if (!isNonEmptyString(parsed.id)) {
      corruptLines += 1;
      continue;
    }
    if (type === "message") {
      const message = isRecord(parsed.message) ? parsed.message : null;
      if (message === null || typeof message.role !== "string") {
        corruptLines += 1;
        continue;
      }
      if (message.role === "assistant") totalAssistantEntries += 1;
    }
    entries.push(parsed);
  }

  if (sessionId === null) return failExtract("no-header", corruptLines);
  const resolvedSessionId = sessionId;
  const path = buildActivePath(entries);

  const rawPrefix: Record<string, unknown>[] = [];
  const projectionCache = new Map<Record<string, unknown>, ProjectionCacheEntry>();
  let previousBaseline: CacheBaseline | null = null;
  let lastModelChangeModelKey: string | null = null;
  const receipts: CacheStepReceipt[] = [];

  for (const entry of path) {
    if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
      const message = entry.message;
      const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
      const usage = isRecord(message.usage) ? message.usage : null;
      const inputTokens = usage === null ? null : nonNegativeFiniteOrNull(usage.input);
      const messageTimestamp =
        typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
          ? message.timestamp
          : null;
      const endedAtMs = messageTimestamp ?? parseIsoMs(entry.timestamp);

      // Non-qualifying steps fall through to `rawPrefix` below and are counted
      // via `totalAssistantEntries - receipts.length`.
      if (
        stopReason !== null
        && stopReason !== "error"
        && stopReason !== "aborted"
        && inputTokens !== null
        && endedAtMs !== null
        && Math.abs(endedAtMs) <= MAX_EPOCH_MS
      ) {
        const contextEntries = computeContextEntries(rawPrefix);
        const edits = new Map<string, Record<string, unknown>>();
        for (const contextEntry of contextEntries) {
          if (contextEntry.type === "context_edit" && isNonEmptyString(contextEntry.targetId)) {
            edits.set(contextEntry.targetId, contextEntry);
          }
        }

        const messages: CacheBaselineMessage[] = [];
        const systemMessages: Record<string, unknown>[] = [];
        for (let index = 0; index < contextEntries.length; index++) {
          const contextEntry = contextEntries[index];
          if (contextEntry === undefined) continue;
          const edit = isNonEmptyString(contextEntry.id) ? edits.get(contextEntry.id) : undefined;
          const projected = projectedForEntry(contextEntry, index, edit, projectionCache);
          messages.push(...projected.baselines);
          systemMessages.push(...projected.systemMessages);
        }

        const baseline = createCacheBaseline({
          endedAtMs,
          modelKey: pairModelKey(message.provider, message.model) ?? lastModelChangeModelKey,
          toolsSignature: currentToolsSignature(systemMessages),
          messages,
        });
        const comparison = compareCacheBaselines(previousBaseline, baseline);
        const cost = usage !== null && isRecord(usage.cost) ? usage.cost : null;
        receipts.push({
          kind: "cache-step",
          harness: "pi",
          source: "history",
          sessionId: resolvedSessionId,
          seq: null,
          at: new Date(endedAtMs).toISOString(),
          endedAtMs,
          modelKey: baseline.modelKey,
          input: inputTokens,
          cacheRead: usage === null ? null : nonNegativeFiniteOrNull(usage.cacheRead),
          cacheWrite: usage === null ? null : nonNegativeFiniteOrNull(usage.cacheWrite),
          costUsd: cost === null ? null : nonNegativeFiniteOrNull(cost.total),
          sameModel: comparison.sameModel,
          systemChanged: comparison.systemChanged,
          toolsChanged: comparison.toolsChanged,
          prefixCommonTokensEst: comparison.prefixCommonTokensEst,
          prefixTotalTokensEst: comparison.prefixTotalTokensEst,
          msSincePrevStep: comparison.msSincePrevStep,
          cacheTtlMs: null,
        });
        previousBaseline = baseline;
      }
    }

    if (entry.type === "model_change") {
      lastModelChangeModelKey =
        pairModelKey(entry.provider, entry.modelId) ?? lastModelChangeModelKey;
    }
    rawPrefix.push(entry);
  }

  return {
    sessionId: resolvedSessionId,
    receipts,
    stepsSkipped: Math.max(0, totalAssistantEntries - receipts.length),
    corruptLines,
    errorReason: null,
  };
}

export const harvestPiFile = Effect.fn("harvestPiFile")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFile(file);
  const extracted = extractPiFileText(Buffer.from(raw).toString("utf8"));
  if (extracted.errorReason !== null || extracted.sessionId === null) {
    const reason: PiHarvestFailureReason = extracted.errorReason ?? "no-header";
    return yield* new PiHarvestError({ file, reason });
  }
  return {
    sessionId: extracted.sessionId,
    receipts: extracted.receipts,
    stepsSkipped: extracted.stepsSkipped,
    corruptLines: extracted.corruptLines,
  } satisfies PiFileHarvest;
});

export const harvestPiSessions = Effect.fn("harvestPiSessions")(function* (root: string) {
  const files = (yield* listFiles(root)).filter(entry => entry.relativePath.endsWith(".jsonl"));
  const seenSessionIds = new Set<string>();
  const receipts: CacheStepReceipt[] = [];
  const filesSkipped: { file: string; reason: string }[] = [];
  let filesRead = 0;
  let stepsSkipped = 0;
  let corruptLines = 0;
  let duplicateSessionsSkipped = 0;

  for (const entry of files) {
    const result = yield* Effect.result(harvestPiFile(entry.path));
    if (result._tag === "Failure") {
      const failure = result.failure;
      filesSkipped.push({
        file: entry.path,
        reason: failure instanceof PiHarvestError ? failure.reason : String(failure),
      });
      continue;
    }
    filesRead += 1;
    if (seenSessionIds.has(result.success.sessionId)) {
      duplicateSessionsSkipped += 1;
      continue;
    }
    seenSessionIds.add(result.success.sessionId);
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
    duplicateSessionsSkipped,
  } satisfies PiHarvestSummary;
});
