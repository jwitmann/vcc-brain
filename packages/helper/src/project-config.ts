import { projectConfigPaths } from "@jwitmann/vcc-brain-core/memory/roots";
import { Effect, FileSystem } from "effect";

// First readable candidate wins: returns the raw project config JSON text
// from `<projectDir>/.vcc-brain/config.json` (legacy `.operator/config.json`
// also checked), or null when none is readable. Shared by the redaction
// policy reader and the mutual-peer reader: both parse the same file with
// their own block semantics, so only the candidate loop lives here.
export const readProjectConfigText = Effect.fn("readProjectConfigText")(function* (
  projectDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const candidate of projectConfigPaths(projectDir)) {
    const text = yield* fileSystem
      .readFileString(candidate)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (text !== null) {
      return text;
    }
  }
  return null;
});
