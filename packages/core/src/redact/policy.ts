// Runtime redaction policy: what to scrub at model-read boundaries.
// Render-time only (preamble, recall/search/read_omitted outputs, query
// excerpts). Nothing here is stored; no mask->original map exists anywhere.
// Structured secrets (provider keys, tokens, private keys, connection URIs,
// KEY=/quoted assignments) are the target. The `llm` preset additionally
// catches bare copulas ("my password is X"); weak single-dictionary-word
// values with no key nearby remain best-effort and are not promised.

import { PRESETS, type Preset } from "flare-redact";

import { failure, isStringArray, success, type Result } from "../utils.ts";

export const REDACTOR_VERSION = "flare-redact/1.15.2";
// 1.15.2 is behavior-identical to 1.15.1 (upstream changelog: 918,608
// comparisons, no finding differences — scan-plan optimization only), so
// this relabel invalidates caches once without changing what is masked.

// Bump alongside the flare-redact dependency when its detector set changes
// behavior. Part of the preamble cache key and fingerprint comparison so
// upgrades and allowlist fixes take effect without restart+mtime games.
export const REDACT_FINGERPRINT_VERSION = `vcc-redact:${REDACTOR_VERSION}`;

export type RedactPreset = Preset;

// `in` walks the prototype chain (`"toString" in {} === true`), so a
// present-but-inherited preset would pass validation and then throw in
// every scrub call (fail-closed DoS: all outputs become refusals). Own
// properties only.
function isKnownPreset(value: unknown): value is RedactPreset {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PRESETS, value);
}

export type RedactPolicy = {
  // Default true: scrub before anything reaches the model.
  readonly enabled: boolean;
  // Goal, not a detector list. `llm` covers prompts and chat.
  readonly preset: RedactPreset;
  // Exact values that must never be masked (example keys, test fixtures).
  // Compared exactly, never as patterns.
  readonly allows: readonly string[];
};

export const DEFAULT_REDACT_POLICY: RedactPolicy = {
  enabled: true,
  preset: "llm",
  allows: [],
};

export function resolveRedactPolicy(partial?: Partial<RedactPolicy> | null): RedactPolicy {
  if (partial === undefined || partial === null) {
    return DEFAULT_REDACT_POLICY;
  }
  return {
    enabled: partial.enabled ?? DEFAULT_REDACT_POLICY.enabled,
    preset: partial.preset ?? DEFAULT_REDACT_POLICY.preset,
    allows: partial.allows ?? DEFAULT_REDACT_POLICY.allows,
  };
}

// Stable config hash for the preamble cache key and fingerprint. Sorted,
// deduplicated, length-prefixed: reordering allows never changes the hash,
// and ["ab","c"] never collides with ["a","bc"].
export function redactConfigHash(policy: RedactPolicy): string {
  const sorted = [...new Set(policy.allows)].sort();
  const allowsPart = sorted.map(value => `${value.length}:${value}`).join(",");
  return `${REDACT_FINGERPRINT_VERSION}|preset=${policy.preset}|enabled=${policy.enabled ? "1" : "0"}|allows=[${allowsPart}]`;
}

export type RedactBlockError = {
  readonly message: string;
};

// Shared block parser behind every adapter's `redact` block: one shape,
// one validation rule, so `{enabled, preset, allows[]}` means the same
// thing in opencode.json, settings.json, profile config, and the shared
// per-project `.vcc-brain/config.json`. Absent block means the base (the
// caller merges over its own defaults); a present block with a wrong-typed
// value is a parse failure, never a silent fallback. The path names the
// surface for error messages ("redact", "vcc-brain.redact",
// "operator.redact").
export function parseRedactBlock(
  block: unknown,
  base: RedactPolicy = DEFAULT_REDACT_POLICY,
  path = "redact",
): Result<RedactPolicy, RedactBlockError> {
  if (block === null || block === undefined) {
    return success(base);
  }
  if (typeof block !== "object" || Array.isArray(block)) {
    return failure({ message: `The "${path}" block must be an object.` });
  }
  const record = block as Record<string, unknown>;
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return failure({ message: `The "${path}.enabled" option must be a boolean.` });
  }
  if (record.preset !== undefined && !isKnownPreset(record.preset)) {
    return failure({
      message: `The "${path}.preset" option must be one of ${Object.keys(PRESETS).join(", ")}.`,
    });
  }
  if (record.allows !== undefined && !isStringArray(record.allows)) {
    return failure({ message: `The "${path}.allows" option must be an array of strings.` });
  }
  return success({
    enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
    preset: isKnownPreset(record.preset) ? record.preset : base.preset,
    allows: isStringArray(record.allows) ? [...record.allows] : base.allows,
  });
}
