# Review — vcc mode threshold compaction requests (fresh pass)

## Scope (this session)

- `packages/opencode-v2/src/context.ts` — removed the `!fullMode` early return that suppressed threshold compaction requests in `"vcc"` mode; requests now fire in both modes, shaping stays with the external engine. Mode comment updated.
- `packages/opencode-v2/test/context.test.ts` — renamed the vcc test; fixture carries untrimmable bulk text so the post-trim estimate stays over threshold, asserting trim + `requestCompaction(SESSION, "ratio")` + no snapshot + one trim receipt.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — vcc paragraph: threshold and task-complete calls both fire, engine shapes; `Last Updated` bumped to November 30, 2026.
- `docs/harnesses/opencode-v2.md` — Context Management + `mode` rows: compaction calls issue in both modes; engine decides how.
- `.dev-framework/review.md` — this file, rewritten fresh (prior pass covered the same set before the date-stamp edit).

## Findings and resolutions

- Root cause (evidence, not assertion): in `vcc` mode nobody scheduled compactions — our threshold path returned early, task-complete was the only caller, and `opencode-vcc-port` shapes compactions but contains zero calls that initiate one. Receipts: 67 trim receipts (e.g. 722K tokens, 281K removed) with no matching threshold compaction. Matches the design-repo spec (trim-then-compact, no mode carve-out); suppression came from the later trim-only mode commit `9d325fc`.
- No-resurrection check: single scheduler (engine never initiates), dedup + pending-cause single-flight + failure backoff untouched, no compaction hook registered in `vcc` mode so shaping stays singular. Task-complete requests already ran this path in `vcc` mode without incident (dozens of shaped receipts).
- DSH package untouched: no mode concept there. CHANGELOG needs no hand-edit (generated from conventional commits at release).

## Peer-review battery

- `style-enforcer` (spec scope): no issues — `#` title + `##` sections match sibling specs, declarative prose, backticks, no tables/diagrams.
- `code-reviewer`: no findings — docs/spec-only change, no executable logic or security surface; prose consistent with the vcc-mode threshold behavior.
- `pattern-guardian`: no drift — no new helpers/abstractions/dependencies; structure matches sibling `implementation.md` bindings.
- `test-grounder` (product-code scope, prior commit): the strengthened vcc test fails on the old early-return path and passes now; full-mode tests unchanged.
- `bun run check` (root): 73 files, 658 tests, all green. `bun run lint:md`: 117 files, 0 issues. `bun run build:opencode-v2` rebuilt gitignored `dist` so the local install picks the fix up on restart.
