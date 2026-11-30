# Review — vcc mode threshold compaction requests

## Scope

- `packages/opencode-v2/src/context.ts` — removed the `!fullMode` early return that suppressed threshold compaction requests in `"vcc"` mode; updated the mode comment.
- `packages/opencode-v2/test/context.test.ts` — renamed the vcc test; fixture now carries untrimmable bulk text so the post-trim estimate stays over threshold, asserting trim + `requestCompaction(SESSION, "ratio")` + no snapshot + one trim receipt.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md`, `docs/harnesses/opencode-v2.md` — threshold calls fire in both modes; the engine shapes, triggers decide when.

## Findings

- Root cause (evidence): in `vcc` mode nobody scheduled compactions — our threshold path returned early, task-complete was the only caller, and the external `opencode-vcc-port` engine shapes compactions but never initiates one. Receipts confirm: 67 trim receipts (e.g. 722K→−281K) with no matching threshold compaction, host bar never dropping. Matches the design-repo spec (trim-then-compact, no mode carve-out); the suppression came from the later trim-only mode commit.
- Division of labor after fix: we trim + request in both modes; in `vcc` mode shaping/recall stay with the engine (no compaction hook, no recall/search tools, no stand-down registered here). No conflict with the one-provider rule — requests and shaping are complementary, not duplicate providers.
- DSH package untouched: no mode concept there.

## Verification

- `bun run build:opencode-v2` rebuilt `dist` (gitignored) so the local plugin install picks the fix up on next session start.
- `bun run check` (root): 73 files, 658 tests, all green.
- `bun run lint:md`: 0 issues.
- Fail-before/pass-after: the strengthened vcc test fails on the old code path (early return → `requestCompaction` never called) and passes now; full-mode tests unchanged.
