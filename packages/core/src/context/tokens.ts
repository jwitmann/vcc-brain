import { encode } from "gpt-tokenizer";

import { isRecord } from "../utils.ts";

// Structural model of a harness request-view message. Field-exact against the
// OpenCode V2 hook event (@opencode/ai 2.0.14 Message schema): a message has a
// role and a `content` array whose elements are discriminated parts. Core
// stays harness-agnostic: parts core does not understand are `unknown` and
// contribute nothing to token counts, matching Magic Compact's default case.

export type RequestMessage = {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: readonly unknown[];
};

export type SystemPromptPart = {
  readonly type: "text";
  readonly text: string;
};

export type ToolCallPart = {
  readonly type: "tool-call";
  readonly id: string;
  readonly name: string;
  readonly namespace?: unknown;
  readonly input: unknown;
};

export type ToolResultPart = {
  readonly type: "tool-result";
  readonly id: string;
  readonly name: string;
  readonly namespace?: unknown;
  readonly result: { readonly type: string; readonly value: unknown };
};

export function isToolCallPart(part: unknown): part is ToolCallPart {
  return (
    isRecord(part)
    && part.type === "tool-call"
    && typeof part.id === "string"
    && typeof part.name === "string"
    && "input" in part
  );
}

export function isToolResultPart(part: unknown): part is ToolResultPart {
  return (
    isRecord(part)
    && part.type === "tool-result"
    && typeof part.id === "string"
    && typeof part.name === "string"
    && isRecord(part.result)
    && "value" in part.result
  );
}

// Provider-reported counts for one finished step, as carried by the host's
// session.step.ended event. A request's true size on v2.0.22 was input plus
// cache read plus cache write.
export type StepTokenCounts = {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

export const ESTIMATOR_SCALE_MIN = 0.5;
export const ESTIMATOR_SCALE_MAX = 4.0;

// Calibrated local context estimator: ratio between the last step's provider
// total (input + cache read + cache write) and the local token count of that
// step's outbound request. Scaling the whole local count (rather than anchoring
// a message prefix) stays accurate when hook trims only change the outgoing
// request or a compaction shrinks history. Pure data kept per session.
export type ContextEstimator = {
  readonly providerTotalTokens: number | null;
  readonly outboundLocalTokens: number | null;
};

export const EMPTY_ESTIMATOR: ContextEstimator = {
  providerTotalTokens: null,
  outboundLocalTokens: null,
};

// An empty disallowed set stops `gpt-tokenizer`'s strict default from throwing
// on literal special-token strings such as `<|endoftext|>`, which appear in
// tool output and transcripts. Omitting `allowedSpecial` keeps those literals
// tokenized as ordinary text rather than as control tokens.
const NO_DISALLOWED_SPECIAL_TOKENS = new Set<string>();

export function countTextTokens(text: string): number {
  return encode(text, { disallowedSpecial: NO_DISALLOWED_SPECIAL_TOKENS }).length;
}

// Pair a finished step's provider total with that request's outbound local
// token count. Non-finite, negative provider totals or non-positive local
// counts clear the anchor so scaling falls back to scale 1.
export function anchorEstimator(
  providerTotalTokens: number | null,
  outboundLocalTokens: number | null,
): ContextEstimator {
  if (
    providerTotalTokens !== null
    && Number.isFinite(providerTotalTokens)
    && providerTotalTokens >= 0
    && outboundLocalTokens !== null
    && Number.isFinite(outboundLocalTokens)
    && outboundLocalTokens > 0
  ) {
    return { providerTotalTokens, outboundLocalTokens };
  }
  return EMPTY_ESTIMATOR;
}

function estimatorScale(estimator: ContextEstimator): number {
  const providerTotal = estimator.providerTotalTokens;
  const outboundLocal = estimator.outboundLocalTokens;
  // typeof guards also protect against legacy pinned runtime shapes after a
  // hot bundle upgrade.
  if (
    typeof providerTotal !== "number"
    || !Number.isFinite(providerTotal)
    || typeof outboundLocal !== "number"
    || !Number.isFinite(outboundLocal)
    || outboundLocal <= 0
  ) {
    return 1;
  }
  const raw = providerTotal / outboundLocal;
  return Math.min(ESTIMATOR_SCALE_MAX, Math.max(ESTIMATOR_SCALE_MIN, raw));
}

export function scaleTokens(estimator: ContextEstimator, localTokens: number): number {
  return Math.round(Math.max(0, localTokens) * estimatorScale(estimator));
}

// Calibrated estimate over every message in the request view. Before any valid
// anchor exists the scale is 1 (pure local count).
export function estimateContextTokens(
  estimator: ContextEstimator,
  messages: readonly RequestMessage[],
): number {
  return scaleTokens(estimator, countRequestMessagesTokens(messages));
}

// Calibrated post-trim estimate from the precomputed untrimmed local count and
// local token reduction, so callers never subtract unscaled local tokens from
// a provider-scaled estimate.
export function estimatePostTrimTokens(
  estimator: ContextEstimator,
  untrimmedLocalTokens: number,
  replacedTokens: number,
): number {
  return scaleTokens(estimator, Math.max(0, untrimmedLocalTokens - replacedTokens));
}

export function countRequestMessagesTokens(messages: readonly RequestMessage[]): number {
  let total = 0;
  for (const message of messages) {
    for (const part of message.content) {
      total += countTextTokens(extractPartTexts(part).join("\n\n"));
    }
  }
  return total;
}

export function countSystemTokens(parts: readonly SystemPromptPart[]): number {
  let total = 0;
  for (const part of parts) {
    total += countTextTokens(part.text);
  }
  return total;
}

// Magic Compact's system-prompt estimation trick (stats/tokenize.ts): when no
// provider count is available for the system prompt, estimate it from the gap
// between the first step's provider-reported total and the locally counted
// user message of that step.
export function estimateSystemTokens(
  firstStepTokens: StepTokenCounts,
  firstUserMessage: RequestMessage | null,
): number {
  const firstUserTokens =
    firstUserMessage === null ? 0 : countRequestMessagesTokens([firstUserMessage]);
  const firstTotal = firstStepTokens.input + firstStepTokens.cacheRead + firstStepTokens.cacheWrite;
  return Math.max(0, firstTotal - firstUserTokens);
}

function extractPartTexts(part: unknown): string[] {
  if (typeof part !== "object" || part === null) {
    return [];
  }

  const type = "type" in part ? part.type : null;
  if (type === "text" && "text" in part && typeof part.text === "string") {
    return [part.text];
  }
  if (type === "reasoning" && "text" in part && typeof part.text === "string") {
    return [part.text];
  }
  if (type === "tool-call") {
    return extractToolCallTexts(part);
  }
  if (type === "tool-result") {
    return extractToolResultTexts(part);
  }
  return [];
}

function extractToolCallTexts(part: object): string[] {
  const texts: string[] = [];
  if ("input" in part && part.input !== undefined) {
    texts.push(stringifyToolContent(part.input));
  }
  return texts;
}

function extractToolResultTexts(part: object): string[] {
  const texts: string[] = [];
  if (!("result" in part) || typeof part.result !== "object" || part.result === null) {
    return texts;
  }

  const result: unknown = part.result;
  if (typeof result === "object" && result !== null && "value" in result) {
    texts.push(stringifyToolContent(result.value));
  }
  return texts;
}

export function stringifyToolContent(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

// Fixed-density text/token primitives shared by recall, search, and compaction
// receipts (distinct from `countTextTokens` above, which runs `gpt-tokenizer`).
const TOKEN_RE = /[a-zA-Z]+|[0-9]+|[^\sa-zA-Z0-9]|\s+/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: sanitizer intentionally matches the ESC byte class.
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: sanitizer intentionally matches the C0/C1 byte classes.
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

// Move the end of a slice to a code-point boundary: a cut must never leave
// a high surrogate without its low half.
function completeCodePointAtEnd(text: string): string {
  return isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(0, -1) : text;
}

// Split text into fixed-density tokens: letter runs, digit runs, single
// punctuation chars, and whitespace runs. Whitespace tokens are included in
// the list but never counted by `countTokens`.
function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

// True when the character carries the 0.6 CJK weight (kana, hangul, Thai,
// Lao, Indic scripts included — same density class, not ideographs only).
function isCjkChar(char: string): boolean {
  const code = char.codePointAt(0) ?? -1;
  return (
    (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x3000 && code <= 0x303f)
    || (code >= 0xff00 && code <= 0xffef)
    || (code >= 0x3040 && code <= 0x30ff)
    || (code >= 0x31f0 && code <= 0x31ff)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0x1100 && code <= 0x11ff)
    || (code >= 0x0e00 && code <= 0x0e7f)
    || (code >= 0x0e80 && code <= 0x0eff)
    || (code >= 0x0900 && code <= 0x097f)
    || (code >= 0x0980 && code <= 0x09ff)
    || (code >= 0x0a00 && code <= 0x0a7f)
    || (code >= 0x0a80 && code <= 0x0aff)
    || (code >= 0x0b00 && code <= 0x0b7f)
    || (code >= 0x0b80 && code <= 0x0bff)
    || (code >= 0x0c00 && code <= 0x0c7f)
    || (code >= 0x0c80 && code <= 0x0cff)
    || (code >= 0x0d00 && code <= 0x0d7f)
    || (code >= 0x0d80 && code <= 0x0dff)
    || (code >= 0x1000 && code <= 0x109f)
    || (code >= 0x1780 && code <= 0x17ff)
  );
}

// Estimate tokens under the character-density conversion (0.3 per non-CJK
// character, 0.6 per CJK character). Integer tenths, exact under ceil for
// long inputs.
function estimateDeepSeekTokens(text: string): number {
  let nonCjk = 0;
  let cjk = 0;
  for (const char of text) {
    if (isCjkChar(char)) cjk += 1;
    else nonCjk += 1;
  }
  return (nonCjk * 3 + cjk * 6) / 10;
}

// Count the non-whitespace tokens of a text under `tokenize`.
function countTokens(text: string): number {
  let count = 0;
  for (const token of tokenize(text)) if (token.trim().length > 0) count += 1;
  return count;
}

// Estimate text size under fixed-density word-class tokens, floored at the
// character-density equivalent so pathological unbroken runs cannot undercount.
export function estimateEntryTokens(text: string): number {
  return Math.max(countTokens(text), Math.ceil(estimateDeepSeekTokens(text)));
}

// Strip carriage returns, ANSI escapes, and control bytes — deterministic
// cleanup, never token-changing rewrites.
export function sanitize(text: string): string {
  let out = text;
  if (out.includes("\r")) out = out.replaceAll("\r", "");
  if (out.includes("\x1b")) out = out.replace(ANSI_RE, "");
  return out.replace(CONTROL_RE, "");
}

export type TruncatedText = {
  readonly text: string;
  readonly truncated: boolean;
};

// Truncate text to a non-whitespace-token budget, preserving exact original
// tokens and appending a provenance note on a cut. Every budget is enforced
// twice — by token count AND by a `limit * 4` character ceiling (floor 32),
// so pathological unbroken runs (base64 blobs, minified files) cannot pass.
export function truncateTokens(text: string, limit: number, ref: string | null): TruncatedText {
  const tokens = tokenize(text);
  let count = 0;
  let cut = tokens.length;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.trim().length === 0) continue;
    count += 1;
    if (count > limit) {
      cut = index;
      break;
    }
  }
  let out = cut >= tokens.length ? text : tokens.slice(0, cut).join("");
  let truncated = cut < tokens.length;
  const maxChars = Math.max(32, limit * 4);
  if (out.length > maxChars) {
    out = completeCodePointAtEnd(out.slice(0, maxChars));
    truncated = true;
  } else if (truncated) {
    out = completeCodePointAtEnd(out);
  }
  if (!truncated) return { text, truncated: false };
  out = out.replace(/\s+$/u, "");
  const note = ref === null ? "...(truncated)" : `...(truncated from ${ref})`;
  return { text: out + note, truncated: true };
}
