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

export function countTextTokens(text: string): number {
  return encode(text).length;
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
