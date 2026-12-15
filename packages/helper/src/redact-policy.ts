import { DEFAULT_REDACT_POLICY, parseRedactBlock } from "@jwitmann/vcc-brain-core/redact/policy";
import { Effect } from "effect";

import { readProjectConfigText } from "./project-config.ts";

// Per-project redaction policy for model-bound Helper output. Reads the
// `redact` block from `<projectDir>/.vcc-brain/config.json` (legacy
// `.operator/config.json` also checked), the same surface every adapter
// parses. Two callers: the recall-cross query/recall excerpts, and the
// `preamble` command, whose stdout the Tier-2 adapters (Codex, Claude Code)
// inject straight into a turn.
//
// Any failure — missing file, bad JSON, wrong-typed block — falls back to
// the default-on policy (over-scrub, never under-scrub), silently like the
// peers reader: everything downstream also scrubs, and a broken config must
// never turn masking off.
export const readProjectRedactPolicy = Effect.fn("readProjectRedactPolicy")(function* (
  projectDir: string | null,
) {
  if (projectDir === null || projectDir.trim() === "") {
    return DEFAULT_REDACT_POLICY;
  }
  const text = yield* readProjectConfigText(projectDir);
  if (text === null) {
    return DEFAULT_REDACT_POLICY;
  }
  try {
    const raw = JSON.parse(text) as unknown;
    const block =
      typeof raw === "object" && raw !== null && "redact" in raw
        ? (raw as { readonly redact?: unknown }).redact
        : undefined;
    const parsed = parseRedactBlock(block, undefined, "redact");
    return parsed.ok ? parsed.value : DEFAULT_REDACT_POLICY;
  } catch {
    // Unparsable first-readable file decides: fall back to the default
    // policy, like the adapters fall back to the base config.
    return DEFAULT_REDACT_POLICY;
  }
});
