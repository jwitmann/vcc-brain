# Review artifact — Helper VCC-engine co-install (2026-12-05)

## Scope (this session)

- `packages/helper/src/commands/install/vcc-engine.ts` — NEW shared module: engine package names, --with-vcc/--without-vcc flags, skipped-hint + result-line helpers
- `packages/helper/src/commands/install/opencode-v2.ts` — takes explicit `withVcc: boolean | null`; co-installs opencode-vcc-compaction with --with-vcc, hint by default, silent brain-only with --without-vcc
- `packages/helper/src/commands/install/pi.ts` — same shape; co-installs npm:pi-tuck
- `packages/helper/src/commands/install/deepseek.ts` — same shape; co-installs dsh-compaction-vcc into web+desktop profiles; profileResult generalized with explicit label param
- `packages/helper/src/cli.ts` — routes optional 3rd flag arg for the three Tier-1 installs, exit-2 usage on unknown flags, HELP documents the flags
- `packages/helper/test/install-update.test.ts` — default-output expectations updated (hint appended); 10 new cases: --with-vcc success/failure per harness, --without-vcc silence, unknown-flag rejection
- `README.md` — pairing section: --with-vcc commands first, manual engine installs kept, third-party confirmation note
- `docs/harnesses/opencode-v2.md` — install section notes --with-vcc
- `docs/harnesses/deepseek.md` — install section notes --with-vcc
- `docs/harnesses/pi.md` — install section notes --with-vcc
- `.vcc-brain-shared/index/helper.md` — index entries for the three rewritten installers + new vcc-engine.ts module

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | ses_dbad3222dffeZ6c3TgkXeoCwaH | reported clean | vcc-engine.ts owns a new concern, explicit-null matches repo style, per-harness reuse consistent |
| style-enforcer | ses_dbad3222dffdsP1czEzcIuSzw4 | reported, both fixed | 1. Dead WITH_VCC/WITHOUT_VCC constants vs cli.ts literals — fixed: cli.ts imports and uses the constants. 2. CliResult annotation inconsistent (deepseek satisfies, opencode/pi bare) — fixed: satisfies CliResult on all opencode-v2/pi returns |
| code-reviewer | ses_dbad32227ffe3QwXh5Bwg7vqz9 | reported clean | exit codes, early returns, flag routing, deepseek label refactor byte-identical; notes: both-fail code masking (accepted, matches deepseek normalization), flag-literal drift (fixed per style) |
| test-grounder | ses_dbad32226ffeb6vsbivT1jJOO0 | grounded, gaps closed | 43/43 pass with subprocess-record assertions; red-green proven by stash probe. 1. Missing pi engine-failure test — added. 2. review.md MD056 table break — fixed |

## Verification

- `bunx vitest run packages/helper/test/install-update.test.ts` → 43 passed. Fail-before: 5 failed on new-source with old expectations (default-output hint); grounder stash probe (new tests on old source) showed 14 failed, both red as expected, green after
- `bun run check packages/helper` → exit 0 (16 files, 180 tests)
- `bun run check` (root) → exit 0 on final tree (88 files, 864 tests)
- `bun run lint:md` → 0 issues in 120 files on final tree
