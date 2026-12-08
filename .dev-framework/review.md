# Review artifact — agent-scoped preamble policy (2026-12-08)

## Scope (this session)

- `packages/opencode-v2/src/agent-config.ts` — new `vcc-brain.agents` block: `parseAgentsConfig`/`parseAgentsBlock` with base threading, `parseAgentPolicy` with per-agent base fallback and null rejection, `resolveAgentPolicy` with default fallback
- `packages/opencode-v2/src/index.ts` — preamble context hook resolves the per-agent policy via `resolveAgentPolicy` and skips injection / maintenance reminder per policy
- `packages/opencode-v2/src/project-config.ts` — `agents` block merged via `parseAgentsBlock(block, base.agents)` with per-block warn-and-keep-base, no local merge helper
- `packages/opencode-v2/test/agent-config.test.ts` — new: defaults, base inheritance, per-agent overrides, merge over base, wrong-type and null rejection, resolve fallback
- `packages/opencode-v2/test/brain-updates-index.test.ts` — new: maintenance opt-out suppresses the brain-update reminder while keeping context
- `packages/opencode-v2/test/index.test.ts` — new: `memoryContext: false` agent receives no injected preamble
- `packages/opencode-v2/test/project-config.test.ts` — new: per-agent merge over base, project partial-override preserves the global sibling field, per-block warn-and-keep-base
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — documents the per-agent policy and `agents` block in Preamble Injection; Last Updated bumped
- `.vcc-brain-shared/index/opencode-v2.md` — new `agent-config.ts` / `agent-config.test.ts` entries

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | ses_dab8f8d32ffeQW2ANCdrWkLA1U | reported → applied | 3 Should-fix (config-shape/base-threading, merge idiom, `parse<Feature>Config` naming); all addressed: renamed to `parseAgentsConfig`/`parseAgentsBlock`, both thread `base`, local map-merge helper removed |
| code-reviewer | ses_dab8f8d33ffe2PHJJckrG5dXwH | error (free-limit) → relaunched | original run errored before reporting; no findings lost, relaunch below is the evidence |
| code-reviewer | ses_dab84536cffeEjWmNzqjlZHKPp | reported → applied | 1 Blocking (project partial per-agent override reset the sibling field to default) fixed by threading the per-agent base through `parseAgentsBlock`; 1 Should-fix (`null` per-agent entry now fails loudly); notes triaged (shared-default reference safe, `__proto__` safe in `Map`, error paths unchanged) |
| style-enforcer | ses_dab8f8d31ffexlcpL1SXVBrEwk | error (free-limit) → relaunched | original run errored before reporting; relaunch below is the evidence |
| style-enforcer | ses_dab84536bffeCO0L5FOTDxr0hn | reported → applied | 2 Should-fix (import alphabetical order in `index.ts`, direct `return block/...` sibling idiom instead of `failure<ConfigError>` rewrap); both applied; 2 Notes accepted (base-default params match sibling family, `describe`/`it` stays file-local) |
| test-grounder | inline (lead) | grounded | fail-before plus full gates below |

## Verification

- `bunx vitest run packages/opencode-v2/test/agent-config.test.ts packages/opencode-v2/test/project-config.test.ts packages/opencode-v2/test/index.test.ts packages/opencode-v2/test/brain-updates-index.test.ts` → 4 files, 38 tests passed (post-fix tree)
- fail-before (src stashed, new tests against old source) → 3 failed / 24 passed; regression probe `preserves the global sibling field` → 1 failed / 10 skipped on old source, passes on new
- `bun run check packages/opencode-v2` → exit 0 (22 files, 219 tests passed)
- `bun run check` (root) → exit 0 (89 files, 879 tests passed; format, lint, tsc clean)
- `bun run lint:md` → 0 issues in 120 files
