# Review artifact — stand-down narrowing + suite speedup (2026-12-02)

## Scope (this session)

Stand-down narrowing (committed `55a5969`):

- `packages/opencode-v2/src/index.ts` — setup/deferred stand-down flips a shaping cell instead of disabling context management; `requestCompaction` forwards through `forwardCompactionRequest`; enforcement + completion always register; recall/search/anchor register only while shaping is active; `let`→`const` cleanup.
- `packages/opencode-v2/src/context.ts` — per-turn snapshot maintenance skipped while shaping stands down; trim and trigger evaluation unchanged.
- `packages/opencode-v2/src/runtime.ts` — optional `isShapingActive` on `ContextManagementDeps`.
- `packages/opencode-v2/src/tool.ts` — tool names split into `TRIM_TOOL_NAMES` / `SHAPING_TOOL_NAMES`.
- `packages/opencode-v2/test/index.test.ts`, `context.test.ts`, `tool.test.ts` — rewritten stand-down expectations + `forwardCompactionRequest` unit tests + stood-down trim/request test.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — "One Shaping Provider Per Session".

Suite speedup (uncommitted, this batch):

- `vitest.config.ts` — `recall-sqlite` project (6 fsync-heavy helper files, max 2 forks) + `unit` project (everything else, full parallelism).
- `packages/helper/src/commands/recall-cross/store.ts` — index DB opens with `PRAGMA journal_mode=WAL` + `synchronous=NORMAL` (rebuildable cache: unreadable reads as cold and re-syncs); schema DDL in one transaction.
- `packages/pi/test/search-sessions.test.ts` — missing-helper test uses a nonexistent bin path (instant ENOENT, hermetic, no real-index dependency).

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| peer review, stand-down (correctness + pattern + style) | agent-1 (no session ID issued in launch receipt) | reported | PASS, no blocking items |
| peer review, speedup (correctness + pattern + style) | agent-2 (no session ID issued in launch receipt) | reported | PASS, no blocking items; 2 non-blocking notes (comment backticks: applied; stronger ENOENT output assertion: left as-is) |

## Verification

- `bun run check packages/opencode-v2` → 21 files, 204 tests, pass.
- `bun run check packages/core` → 22 files, 206 tests, pass.
- `bun run check` (root) → 88 files, 854 tests, pass (multiple runs; wall 60–108s depending on box load — HDD fsync contention, documented cause).
- New stand-down tests failed before the change (4 failures observed) and pass after.
- Suite evidence: heavy-file subset 94s → 47s with capped forks; WAL 47s → 39s isolated; pi search-sessions file 2.2s → 0.6s; full suite 95–105s flaky → ~60s, zero failures across repeated runs.
- test-grounder: fail-before observed for both batches; `forwardCompactionRequest` covers all 6 shaping/cause combinations; reviewer verified project partition (`--project recall-sqlite` collects only recall-cross tests, `unit` contains none) and scoped runs still work.
