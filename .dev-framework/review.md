# Review artifact — commit pending verification conventions (2026-12-02)

## Scope (this session)

Collecting two pending working-tree changes (not authored in this session; last commits by Calvados):

- `.dev-framework.yml` — lint gate for `.ts` files pinned to `./node_modules/.bin/biome` instead of `bun x biome`.
- `.vcc-brain-shared/vcc-brain.md` — new `Verification and completion` section (workspace-first investigation, project test/lint entry points, single final full check, fresh review artifact before completion, no overlapping runs, commit-after-green, reference-wiring check).
- `.dev-framework/review.md` — this artifact.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| docs cadence (`lint:md`) | n/a (inline) | done | 0 issues in 120 files, see Verification |

No product code in scope: per the gate's docs-only rule, markdown lint is the entire battery. No specialists, no test-grounder (nothing behavioral to ground).

## Verification

- `bun run lint:md` → 0 issues in 120 files (covers the shared instructions edit and this artifact).
- `git diff --stat` → 2 files, 13 insertions, 1 deletion; `git log` attributes both files' last commits to Calvados — collected, not authored, here.
- Prior session work (stand-down narrowing, suite speedup) is committed separately with its own battery; unchanged by this task.
