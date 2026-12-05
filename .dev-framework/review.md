# Review artifact — --with-vcc documentation pass (2026-12-05)

## Scope (this session)

Docs-only follow-up to `aae3059` (Helper VCC-engine co-install). No product-code behavior changed; the one `.ts` file is a template string.

- `packages/helper/README.md` — install block notes --with-vcc for opencode/pi/deepseek + third-party confirmation
- `packages/opencode-v2/README.md` — install notes --with-vcc (opencode-vcc-compaction)
- `packages/pi/README.md` — install notes --with-vcc (pi-tuck, third-party)
- `packages/deepseek/README.md` — install notes --with-vcc (dsh-compaction-vcc, third-party)
- `packages/helper/src/templates/project/shared-readme.ts` — seed adds one --with-vcc line (content-only, no logic)
- `.vcc-brain-shared/README.md` — install snippet adds one --with-vcc line
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — Package documents --with-vcc/--without-vcc; date bumped to December 5, 2026
- `.vcc-brain-shared/specs/pi/implementation.md` — Package documents --with-vcc/--without-vcc; date bumped to December 5, 2026
- `.vcc-brain-shared/specs/deepseek/implementation.md` — Installation documents four-result --with-vcc flow; date bumped to December 5, 2026

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | n/a (docs-only) | n/a | one-line flag notes reuse the exact engine names from vcc-engine.ts; no new abstraction |
| style-enforcer | n/a (docs-only) | n/a | declarative wording, H3-or-below preserved, backticks for commands/flags, spec date-bump convention followed |
| code-reviewer | n/a (docs-only) | n/a | no logic changed; flag semantics in prose match cli.ts behavior (default hint, silent --without-vcc, four-result deepseek) |
| test-grounder | n/a (docs-only) | verified | templates + install suites pass, proving the template edit broke nothing |

## Verification

- `bun run lint:md` → 0 issues in 120 files
- `bunx vitest run packages/helper/test/templates.test.ts packages/helper/test/install-update.test.ts` → 49 passed
