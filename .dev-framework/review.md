# Review artifact — Vitest 4 poolOptions migration (2026-12-08)

## Scope (this session)

- `vitest.config.ts` — `poolOptions: { forks: { maxForks: 2 } }` → top-level `forks: { maxForks: 2 }` in the `recall-sqlite` project (Vitest 4 removed `test.poolOptions`). Single occurrence repo-wide; behavior unchanged (2-fork cap preserved).

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: one-key change, comment block untouched |
| pattern-guardian | n/a (inline) | reported | Clean: matches Vitest 4 migration guide (`poolOptions.forks` → `forks`) |
| code-reviewer | n/a (inline) | reported | Clean: cap value preserved, project scoping unchanged |

## Verification

- `bunx vitest run --project unit packages/core/src/agent-policy.test.ts` → 26/26 pass, no deprecation warning.
- `bunx vitest list --project recall-sqlite` → collects cleanly, zero deprecation mentions.
- `./scripts/check.sh` → exit 0, log contains zero `DEPRECATED`/`poolOptions` mentions.
