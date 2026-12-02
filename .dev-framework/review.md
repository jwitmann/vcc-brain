# Review artifact — split sqlite tests out of routine path (2026-12-02)

## Scope (this session)

- `package.json` — `test` now runs the unit project only; added `test:sqlite` (recall-sqlite project) and `test:all` (both). Gate command unchanged, automatically fast.
- `scripts/check.sh` — root and package paths honor `SKIP_SQLITE=1` for unit-only runs; default stays full so `release.sh` and CI are unaffected.
- `.vcc-brain-shared/vcc-brain.md` — Verification section records the split: routine `SKIP_SQLITE=1`, full unskipped pre-release or after recall-cross changes.
- `.dev-framework/review.md` — this artifact.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern (inline) | n/a | done | New script names follow existing `build:*`/`install:*` colon convention; flag honors existing env-guard style. No new abstraction. |
| style (inline) | n/a | done | sh syntax matches check.sh; md lint clean, see Verification. |
| test-grounder | n/a | done | GROUNDED — three runs below, all exit 0 on final tree. |

No specialists dispatched: build-wiring change with no product-code surface; checks run inline at the same bar.

## Verification

- `SKIP_SQLITE=1 bun run check` → exit 0, 82 files / 788 tests (unit only).
- `SKIP_SQLITE=1 bun run check packages/helper` → exit 0, 104 tests.
- `bun run test:sqlite --run packages/helper/test/recall-cross-pi.test.ts` → 17 passed (slow path intact).
- `bun run lint:md` → 0 issues.
- Full unskipped `bun run check` not re-run: no product-code change in this batch; last full green stands (release `6045ef2` validation), and release.sh re-validates fully anyway.
