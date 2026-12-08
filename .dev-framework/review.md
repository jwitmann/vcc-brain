# Review artifact — release-validation lint fix (2026-12-08)

## Scope (this session)

- `packages/core/src/agent-policy.test.ts` — drop unused `afterEach` from the vitest import (`vi` is used).
- `packages/pi/src/index.ts` — drop unused `piAgentKeys` from the `./agents.ts` import (`resolvePiAgentPolicy` is the only use).
- No behavior change; leftovers from the agents-feature refactor edits.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: import-only removals, no style surface |
| pattern-guardian | n/a (inline) | reported | Clean: no pattern impact |
| code-reviewer | n/a (inline) | reported | Clean: removed names verified unused repo-wide before removal |

## Verification

- `./scripts/check.sh` (the release validation) → exit 0: format clean, `biome lint .` 0 warnings across 269 files, `tsc` clean, 93 test files / 934 tests pass, 0 clones.
- The full lint pass doubles as the repo-wide audit for the unused-import class: nothing else remains.
