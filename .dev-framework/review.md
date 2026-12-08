# Review artifact — engine model-tool detection (2026-12-08)

## Scope (this session)

- `packages/opencode-v2/src/provider-detect.ts` — added `vcc_recall`/`vcc_search` to the external-engine tool set; comment records hyphen slash-commands vs underscore model tools (live signal since engine 3760dc9)
- `packages/opencode-v2/test/provider-detect.test.ts` — underscore cases added to the exact-name test

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | n/a (proportional) | n/a | no new abstraction; extends the existing exact-match set in place |
| style-enforcer | n/a (proportional) | n/a | set literal + comment match surrounding style |
| code-reviewer | n/a (proportional) | self-checked | additive exact-match only; fail-closed preserved; no collision with `vcc-brain-*`; hyphen entries retained for merging hosts |
| test-grounder | inline | grounded | new assertions fail on old set (1 failed), pass on new (5/5); package gate exit 0 (204 tests); root exit 0 (864 tests); lint:md clean |

## Verification

- `bunx vitest run packages/opencode-v2/test/provider-detect.test.ts` (old source) → 1 failed / 4 passed
- same file (new source) → 5 passed
- `bun run check packages/opencode-v2` → exit 0
- `bun run check` (root) → exit 0 on final tree (88 files, 864 tests)
- `bun run lint:md` → 0 issues in 120 files
