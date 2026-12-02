# Review artifact — recall-tool confusion guardrails (2026-12-02)

## Scope (this session)

- `packages/opencode-v2/src/compaction-compiler.ts` — hardened `recallGuide`: current-vs-other-session scoping, `read_omitted` limits, never-invent-workaround rule.
- `packages/opencode-v2/src/tool.ts` — `vcc-brain-recall` description routes other sessions to `vcc-brain-recall-session`.
- `packages/opencode-v2/test/compaction-compiler.test.ts` — new guide-disambiguation assertions.
- `packages/opencode-v2/test/tool.test.ts` — new recall-description cross-ref assertions.
- `packages/pi/src/compaction-compiler.ts` — `PI_RECALL_GUIDE` brought to parity with the hardened opencode guide.
- `packages/pi/src/context-handler.ts` — pi `vcc-brain-recall` description routes other sessions to `vcc-brain-recall-session`.
- `packages/pi/test/compaction-compiler.test.ts` — new pi guide-disambiguation assertions.
- `packages/deepseek/src/tool.ts` — `RECALL_DESCRIPTION` routes other sessions to `vcc-brain-recall-session`.
- `packages/deepseek/test/tool.test.ts` — new recall-description cross-ref assertion.
- `packages/pi/src/search-sessions.ts` — removed unused `HelperRunResult` import (pre-existing biome `noUnusedImports` warning that reds the root gate; single-occurrence import, no behavior change).

## Review battery

| Reviewer | Outcome |
|---|---|
| style-enforcer (odf-style-enforcer-2) | No findings — naming, string-concat, comment, and file conventions conform (read-only inspection; shell denied in that session). |
| code-reviewer (odf-code-reviewer-3) | No blocking defects. 4 should-fix, all pre-existing and outside the diff (opencode `projectResultValue`/`toBlock` `"undefined"` strings; pi `stringifyPiInput(undefined)`; pi raw-mime block types). Left untouched as out of scope; none touched by this session's lines. |
| pattern-guardian (odf-pattern-guardian-1) | No drift. 1 note: `isTaggedCheckpointBlocks` duplicated verbatim in opencode-v2 and pi compilers — candidate core helper, no divergence, left as is. |
| test-grounder | Fail-before/pass-after proven under vitest: 4 new tests fail on original sources (4 failed files, 4 failed / 64 passed), all 68 pass with the fix. |

## Verification

- `bunx vitest run <4 touched test files>` (sources stashed) → 4 failed, 64 passed — fail-before holds.
- `bunx vitest run <same 4 files>` (fix applied) → 4 files, 68 tests passed.
- `bun run check packages/opencode-v2` → 21 files, 202 tests passed.
- `bun run check packages/deepseek` → 9 files, 82 tests passed.
- `bun run check packages/pi` → 15 files, 164 tests passed; gate exits 1 on a pre-existing biome `noUnusedImports` warning (`search-sessions.ts:6` unused `HelperRunResult`), proven present on a clean tree via `git stash` + `biome lint`. Not introduced here; reported, not fixed (out of scope).
- `bun run check` (root, full) → exit 0: 88 test files, 852 tests passed; biome format+lint, markdownlint, jscpd clean. (The pi `search-sessions.ts` unused-import warning that previously reddened the gate is fixed above; biome collapsed the import to one line.)
- `bun test` direct runs of these files are NOT valid evidence: `vi.mocked is not a function` under bun's runner (project uses vitest).

## Resolutions

- No blocking findings to resolve — battery is green except the pre-existing pi lint warning above.
- code-reviewer should-fix quartet and pattern-guardian duplication note recorded here as known pre-existing items for their owners; expanding this change to fix them would violate scope discipline.
