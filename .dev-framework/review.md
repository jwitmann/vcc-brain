# Review artifact — narrow stand-down to shaping + pressure (2026-12-02)

## Scope (this session)

- `packages/opencode-v2/src/index.ts` — setup/deferred stand-down flips a shaping cell instead of disabling context management; `requestCompaction` wrapper forwards through `forwardCompactionRequest`; enforcement + completion always register; recall/search/anchor tools register only while shaping is active.
- `packages/opencode-v2/src/context.ts` — per-turn snapshot maintenance skipped while shaping stands down; trim and trigger evaluation unchanged.
- `packages/opencode-v2/src/runtime.ts` — optional `isShapingActive` on `ContextManagementDeps` (undefined = active).
- `packages/opencode-v2/src/tool.ts` — tool names split into `TRIM_TOOL_NAMES` and `SHAPING_TOOL_NAMES` (`CONTEXT_MANAGEMENT_TOOL_NAMES` kept as the union).
- `packages/opencode-v2/test/index.test.ts` — three stand-down tests rewritten to partial behavior; `forwardCompactionRequest` predicate unit test added.
- `packages/opencode-v2/test/context.test.ts` — new test: trim + compaction request fire while shaping stands down, snapshot skipped.
- `packages/opencode-v2/test/tool.test.ts` — tool-list test asserts the trim/shaping split.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — "One Shaping Provider Per Session" section; anchor tool registration note.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| peer-review (correctness + pattern + style) | agent-1 (no session ID issued in launch receipt) | reported | PASS, no blocking items |

## Verification

- `bun run check packages/opencode-v2` → 21 files, 204 tests, pass (observed 19:40 UTC).
- `bun run check packages/core` → 22 files, 206 tests, pass (observed 19:38 UTC).
- `bun run check` (root) → 88 files, 854 tests, pass (observed 19:40 UTC, final tree).
- test-grounder: new index/context/tool tests fail before the change (4 failures observed pre-fix) and pass after; `forwardCompactionRequest` covers all 6 shaping/cause combinations.
