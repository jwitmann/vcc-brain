import { createHash } from "node:crypto";

import { isRecord } from "../utils.ts";
import { countRequestMessagesTokens, type RequestMessage } from "./tokens.ts";

// Canonical JSON + baseline comparison for `cache-step` telemetry. Pure and
// harness-agnostic so offline harvesters and live adapter hooks compute the
// exact same per-message token estimates, signatures, and common-prefix sizes.

export type CacheBaselineMessage = {
  readonly role: string;
  readonly signature: string;
  readonly tokens: number;
};

export type CacheBaseline = {
  readonly endedAtMs: number;
  readonly modelKey: string | null;
  readonly systemSignature: string;
  readonly toolsSignature: string | null;
  readonly messages: readonly CacheBaselineMessage[];
  readonly totalTokens: number;
};

export type CacheBaselineInput = {
  readonly endedAtMs: number;
  readonly modelKey: string | null;
  readonly toolsSignature: string | null;
  readonly messages: readonly CacheBaselineMessage[];
};

export type CacheStepComparison = {
  readonly sameModel: boolean;
  readonly systemChanged: boolean;
  readonly toolsChanged: boolean | null;
  readonly prefixCommonTokensEst: number;
  readonly prefixTotalTokensEst: number;
  readonly msSincePrevStep: number | null;
};

function serializeCanonical(value: unknown): string | undefined {
  if (value === null || value === undefined) return value === null ? "null" : undefined;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => serializeCanonical(item) ?? "null").join(",")}]`;
  }
  if (isRecord(value)) {
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const serialized = serializeCanonical(value[key]);
      if (serialized !== undefined) entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
    return `{${entries.join(",")}}`;
  }
  return undefined;
}

// JSON-string-compatible canonical serialization: object keys sorted
// recursively, undefined object properties omitted, array undefined becomes
// null, non-finite numbers become null. Top-level non-JSON values become null.
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value) ?? "null";
}

export function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// Normalize DSH content blocks to Core token-counter parts (Core counts
// `text`/`reasoning` `.text` and `tool-call` `.input`). Images, files,
// tool-change blocks, and unknown blocks become deterministic local text
// placeholders for local `Est` counting and canonical signatures. Shared by
// Helper's offline DSH harvester and DSH's live `cache-step` emitter so history
// and live baselines hash identically; raw media bytes never enter the
// tokenizer or receipts.
export function normalizeDshParts(content: readonly unknown[]): readonly unknown[] {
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

const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const BRANCH_SUMMARY_PREFIX =
  "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
const BRANCH_SUMMARY_SUFFIX = "</summary>";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function joinTextBlocks(content: unknown, separator: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join(separator);
}

// Join text blocks of a `toolResult` content value into the result text string
// consumed by Core's `tool-result` part extractor.
function toolResultText(content: unknown): string {
  return joinTextBlocks(content, "\n\n");
}

// Port of `pi-ai` `contentText` (text blocks joined by newline).
function contentText(content: unknown): string {
  return joinTextBlocks(content, "\n");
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
// Shared by Helper's offline Pi harvester and Pi's live `cache-step` emitter.
export function piCurrentToolsSignature(
  systemMessages: readonly Record<string, unknown>[],
): string {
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

// Maps projected Pi `AgentMessage`-shaped messages to `CacheBaselineMessage`
// records: `system` entries count `getSystemMessageText` tokens and also carry
// a non-text `system-state` part (`sections`, `toolsAdded`, `toolsRemoved`)
// that hashes into `signature` with zero counted tokens; `convertToLlm` role
// mappings (`custom`/`branchSummary`/`compactionSummary` -> `user`,
// non-excluded `bashExecution` -> rendered `user` text, core roles pass
// through, other roles skipped) use `cacheMessageFromParts`. Shared single
// source of truth between Helper's offline Pi harvester (projected entries)
// and Pi's live `cache-step` emitter (`context` `event.messages`).
export function normalizePiBaselines(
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

function countRole(role: string): RequestMessage["role"] {
  if (role === "user" || role === "assistant" || role === "tool") return role;
  return "system";
}

// `parts` must be Core-compatible JSON-safe content parts (text, reasoning,
// tool-call with `input`, tool-result with `result.value`, or normalized text
// placeholders for non-text blocks). Callers normalize host block shapes into
// those part types before calling so tokens and signatures stay comparable.
export function cacheMessageFromParts(
  role: string,
  parts: readonly unknown[],
): CacheBaselineMessage {
  const tokens = countRequestMessagesTokens([{ role: countRole(role), content: parts }]);
  return { role, signature: hashCanonical({ role, parts }), tokens };
}

export function createCacheBaseline(input: CacheBaselineInput): CacheBaseline {
  const systemSignatures: string[] = [];
  let totalTokens = 0;
  for (const message of input.messages) {
    if (message.role === "system") systemSignatures.push(message.signature);
    totalTokens += message.tokens;
  }
  return {
    endedAtMs: input.endedAtMs,
    modelKey: input.modelKey,
    systemSignature: hashCanonical(systemSignatures),
    toolsSignature: input.toolsSignature,
    messages: input.messages,
    totalTokens,
  };
}

// Compare one step's outbound baseline with the previous recorded step's
// outbound baseline. First recorded step in a session (`previous === null`)
// reports no prior model/prefix continuity: `sameModel: false`,
// `systemChanged: false`, `toolsChanged: false`, `prefixCommonTokensEst: 0`,
// `msSincePrevStep: null`. `sameModel` is false when either `modelKey` is null.
// `toolsChanged` is null when either tools signature is null (unknown).
export function compareCacheBaselines(
  previous: CacheBaseline | null,
  current: CacheBaseline,
): CacheStepComparison {
  if (previous === null) {
    return {
      sameModel: false,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
      prefixTotalTokensEst: current.totalTokens,
      msSincePrevStep: null,
    };
  }

  let commonTokens = 0;
  for (const [index, currentMessage] of current.messages.entries()) {
    const previousMessage = previous.messages[index];
    if (previousMessage === undefined || previousMessage.signature !== currentMessage.signature) {
      break;
    }
    commonTokens += currentMessage.tokens;
  }

  return {
    sameModel:
      current.modelKey !== null
      && previous.modelKey !== null
      && current.modelKey === previous.modelKey,
    systemChanged: current.systemSignature !== previous.systemSignature,
    toolsChanged:
      current.toolsSignature === null || previous.toolsSignature === null
        ? null
        : current.toolsSignature !== previous.toolsSignature,
    prefixCommonTokensEst: commonTokens,
    prefixTotalTokensEst: current.totalTokens,
    msSincePrevStep: Math.max(0, current.endedAtMs - previous.endedAtMs),
  };
}
