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
