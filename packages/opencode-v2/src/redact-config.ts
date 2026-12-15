import {
  DEFAULT_REDACT_POLICY,
  parseRedactBlock as parseCoreRedactBlock,
  type RedactPolicy,
} from "@jwitmann/vcc-brain-core/redact/policy";

import type { ConfigError } from "./context-config.ts";
import { readOptionBlock } from "./options.ts";
import type { Result } from "./utils.ts";

export type { RedactPolicy };

// Parses the operator.redact block from opencode.json options. Absent means
// the defaults (scrub on, `llm` preset, no allows); a present block with a
// wrong-typed value is a parse failure, not a silent fallback, matching the
// other operator blocks. Unknown keys are ignored, as in the options parser.
const REDACT_OPTIONS_PATH = "operator.redact";

export function parseRedactConfig(
  options: unknown,
  base: RedactPolicy = DEFAULT_REDACT_POLICY,
): Result<RedactPolicy, ConfigError> {
  const block = readOptionBlock(options, "redact");
  if (!block.ok) {
    return block;
  }
  return parseCoreRedactBlock(block.value, base, REDACT_OPTIONS_PATH);
}

// Block-level parser so a project-local file can merge over an already
// parsed base. Same shape, path without the wrapper (the project file has
// no `operator` wrapper). The options wrapper above preserves the
// opencode.json contract unchanged.
export function parseRedactBlock(
  block: Record<string, unknown> | null,
  base: RedactPolicy = DEFAULT_REDACT_POLICY,
): Result<RedactPolicy, ConfigError> {
  return parseCoreRedactBlock(block, base, "redact");
}
