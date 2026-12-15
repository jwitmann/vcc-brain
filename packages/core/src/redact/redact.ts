// Single scrub call for every model-read boundary. Synchronous, pure,
// deterministic: same input plus same policy always yields the same output.
// No findings escape this module: not the values, not the detectors, not a
// count. Callers only ever learn whether something was masked.
//
// Callers scrub on the way out and store nothing new. Verbatim stores
// (snapshots, omission payloads, logs) stay raw on disk behind 0700/0600;
// their tool outputs pass through here on read. Never scrub tool-call
// inputs in place.

import { redact } from "flare-redact";

import { redactConfigHash, resolveRedactPolicy, type RedactPolicy } from "./policy.ts";

export type ScrubResult = {
  readonly text: string;
  readonly masked: boolean;
};

export type ScrubFailure = {
  readonly reason: string;
  readonly cause: unknown;
};

// Fail-closed at the call site, never fail-open: a throw here must skip
// the turn (counted) or return the diagnostic, never insert raw text.
// This function itself never throws for policy reasons; unexpected
// exceptions from the detector propagate as ScrubFailure for the caller
// to handle outside any write transaction.
export function scrubText(
  input: string,
  partial?: Partial<RedactPolicy> | null,
): ScrubResult | ScrubFailure {
  const policy = resolveRedactPolicy(partial);
  if (!policy.enabled) {
    return { text: input, masked: false };
  }
  try {
    const text = redact(input, {
      preset: policy.preset,
      allow: policy.allows.length > 0 ? [...policy.allows] : undefined,
    });
    return { text, masked: text !== input };
  } catch (cause) {
    return { reason: "redact-failed", cause };
  }
}

export function isScrubFailure(result: unknown): result is ScrubFailure {
  return typeof result === "object" && result !== null && "reason" in result;
}

// Tool-output boundary: scrub model-bound content, fail closed to a fixed
// refusal (never raw text) on detector failure. Outputs only — never pass
// tool-call inputs through here (see the write-incident note on scrubText).
export const SCRUB_REFUSAL =
  "Content withheld: redaction failed for this output. Retry the read; if it persists, run `vcc-brain-helper memory check`.";

export function scrubToolContent(content: string, partial?: Partial<RedactPolicy> | null): string {
  const result = scrubText(content, partial);
  if (isScrubFailure(result)) {
    return SCRUB_REFUSAL;
  }
  return result.text;
}

// Guidance-fragment boundary: briefs and inline agent config enter the
// turn verbatim, so they scrub like memory. A detector failure drops the
// fragment (empty string), never the turn: the preamble half is already
// scrubbed, so failing closed here means guidance-less, not memory-less.
export function scrubGuidanceText(
  guidance: string,
  partial?: Partial<RedactPolicy> | null,
): string {
  if (guidance === "") {
    return "";
  }
  const result = scrubText(guidance, partial);
  return isScrubFailure(result) ? "" : result.text;
}

// Checkpoint-body boundary: instant compaction replaces history in the
// model's view, so compiled entries scrub like any other model-bound text.
// A detector failure keeps the sequence pointer and drops the body, so the
// entry stays recallable while its content never leaves unmasked.
export function scrubCheckpointText(
  text: string,
  seq: number,
  partial: Partial<RedactPolicy> | null,
): string {
  const result = scrubText(text, partial);
  if (isScrubFailure(result)) {
    return `* [content withheld: redaction failed] (seq ${seq})`;
  }
  return result.text;
}

export { redactConfigHash };
export type { RedactPolicy };
