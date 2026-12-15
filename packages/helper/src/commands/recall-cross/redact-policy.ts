import { projectConfigPaths } from "@jwitmann/vcc-brain-core/memory/roots";
import { DEFAULT_REDACT_POLICY, parseRedactBlock } from "@jwitmann/vcc-brain-core/redact/policy";
import { Effect, FileSystem } from "effect";

// Per-project redaction policy for model-bound query excerpts. Reads the
// `redact` block from `<projectDir>/.vcc-brain/config.json` (legacy
// `.operator/config.json` also checked), same surface every adapter parses.
// Any failure — missing file, bad JSON, wrong-typed block — falls back to
// the default-on policy (over-scrub, never under-scrub), silently like the
// peers reader: the excerpt layer is a best-effort mask over stores that
// stay raw on disk, and the adapters double-scrub every reply.
export const readProjectRedactPolicy = Effect.fn("readProjectRedactPolicy")(function* (
  projectDir: string | null,
) {
  if (projectDir === null || projectDir.trim() === "") {
    return DEFAULT_REDACT_POLICY;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  for (const candidate of projectConfigPaths(projectDir)) {
    const text = yield* fileSystem
      .readFileString(candidate)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (text === null) {
      continue;
    }
    try {
      const raw = JSON.parse(text) as unknown;
      const block =
        typeof raw === "object" && raw !== null && "redact" in raw
          ? (raw as { readonly redact?: unknown }).redact
          : undefined;
      const parsed = parseRedactBlock(block, undefined, "redact");
      if (!parsed.ok) {
        return DEFAULT_REDACT_POLICY;
      }
      return parsed.value;
    } catch {
      // Unparsable first-readable file decides: fall back to the default
      // policy, like the adapters fall back to the base config.
      return DEFAULT_REDACT_POLICY;
    }
  }
  return DEFAULT_REDACT_POLICY;
});
