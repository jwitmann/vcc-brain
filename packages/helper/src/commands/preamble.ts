import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderPreamble } from "@jwitmann/vcc-brain-core/preamble";
import { Effect } from "effect";

import { readProjectRedactPolicy } from "../redact-policy.ts";
import type { CliContext } from "../utils.ts";

// `vcc-brain-helper preamble` is not just a terminal preview: the Tier-2
// adapters (Codex, Claude Code) spawn it and inject stdout into the model
// turn, so it resolves the project's redaction policy exactly like the
// Tier-1 adapters resolve theirs. Default-on when unconfigured, and a
// broken block resolves to the default rather than to raw memory.
export const preamble = Effect.fn("preamble")(function* (context: CliContext) {
  const snapshot = yield* Effect.promise(() => loadMemorySnapshot(context.cwd, context.home, true));
  const roots = yield* Effect.promise(() => resolveBrainRoots(context.cwd, context.home));
  const redactPolicy = yield* readProjectRedactPolicy(context.cwd);
  return {
    exitCode: 0,
    output: renderPreamble(
      snapshot,
      {
        shared: roots.sharedDisplay,
        private: roots.privateDisplay,
        user: roots.userDisplay,
        legacyIgnored: {
          private: roots.privateLegacyAlsoExists,
          shared: roots.sharedLegacyAlsoExists,
          user: roots.userLegacyAlsoExists,
        },
      },
      redactPolicy,
    ).content,
  };
});
