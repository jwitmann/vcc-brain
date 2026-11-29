# Review — compaction anchor (2026-11-29 session, branch `feat/compaction-anchor`, second pass)

## Scope

Product code + docs. Deterministic task-anchor channel for VCC compaction.
Every file changed this session (branch `main...HEAD`, 24 files):

- `.dev-framework/review.md` — this artifact (committed prior pass, rewritten now).
- `.vcc-brain-shared/catalog.md` — catalog entry for the new spec.
- `.vcc-brain-shared/specs/compaction-anchor.md` (new) — standalone contract:
  session-namespaced file-backed anchor KV, lifecycle, staleness-as-id-check,
  shaping view, resume rule, host bindings, adversarial test.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — Task Anchor
  binding section + date bump.
- `.vcc-brain/specs/working-state.md` — private session notes (git-ignored,
  not committable; covered here for completeness).
- `packages/core/package.json` — `./context/anchor` export entry.
- `packages/core/src/context/anchor.ts` (new) — `anchorSet`/`anchorGet`/
  `anchorClear`, `renderAnchorView`, `renderAnchorResumeSection`,
  deepened record guard, line sanitization.
- `packages/core/src/context/anchor.test.ts` (new, 8 tests).
- `packages/core/src/context/compaction.ts` — `anchorView` field + verbatim rule.
- `packages/core/src/context/compaction.test.ts` — explicit nulls + 2 new tests.
- `packages/core/src/prompts/preamble-v1.ts`, `preamble-v2.ts` — resume tenet line.
- `packages/core/src/utils.ts` — shared `isStringArray` guard export.
- `packages/deepseek/src/shaping.ts` — explicit `anchorView: null` (byte-identical).
- `packages/opencode-v2/src/anchor.ts` (new) — `stageAnchor`/
  `consumeStagedAnchor` (retain-on-write-failure)/`loadSessionAnchor`.
- `packages/opencode-v2/src/compaction.ts` — consume in hook, `onAnchorWritten`.
- `packages/opencode-v2/src/index.ts` — stateDirectory, cache eviction, tool registration.
- `packages/opencode-v2/src/preamble.ts` — anchor resume section via core renderer.
- `packages/opencode-v2/src/refresh.ts` — stateDirectory passthrough.
- `packages/opencode-v2/src/runtime.ts` — `PendingAnchor` as `Omit<AnchorRecord, ...>`.
- `packages/opencode-v2/src/tool.ts` — `vcc-brain-anchor` stage/clear producer tool.
- `packages/opencode-v2/test/anchor.test.ts` (new, 4 tests incl. retain-on-failure).
- `packages/opencode-v2/test/compaction.test.ts` — `onAnchorWritten: null` in DEPS.
- `packages/opencode-v2/test/index.test.ts` — tool count 7, removal list +anchor.
- `packages/opencode-v2/test/preamble.test.ts` — stateDirectory + 2 resume tests.
- `packages/opencode-v2/test/tool.test.ts` — anchor tool stage/clear test, `rm` mock.
- Note: gate-listed `packages/core/src/context/store.ts` has zero diff vs main
  (verified `git diff main...HEAD --name-only`); transient tracker entry, no change.

## Cadence applied

Full battery, second pass on the fix deltas (first-pass reports reused where
scope unchanged): style-enforcer, pattern-guardian, code-reviewer as parallel
subagents; test-grounder evidence below. Markdown lint on changed docs.

## Findings and resolutions

- Style should-fix: `as` casts in anchor tool after manual guards → narrowed
  into typed `const ...Raw: unknown` locals, guarded, then assigned (no casts).
- Style/pattern should-fix (same finding, both reporters): local `isStringArray`
  duplicated in `tool.ts` vs core `anchor.ts` → exported from core `utils.ts`
  (alongside `isRecord`), reused in tool + guard; `isAnchorRecord` rewritten
  cast-free on `isRecord` with dot access (also satisfies `useLiteralKeys`).
- Style should-fix: untyped test helpers → `stagedFields(): PendingAnchor`,
  `sampleRecord(): AnchorRecord`, typed `silentDeps`.
- Style note rejected (out of scope, pre-existing): `let sequence` in `tool.ts`
  recall-cross section is not this branch's code; untouched.
- Style claim rejected with evidence (unchanged): H1/H2 in specs matches all
  sibling specs (`commands.md`, `preamble.md`, `index-staleness.md`).
- Pattern: `PendingAnchor` duplication resolved via `Omit`; render ownership
  single-sourced in core; anchor tool registration matches sibling conventions
  (codemode false, hyphenated name, full-mode-only, stand-down covered).
- Code-reviewer final pass: Blocking none, should-fix none. Verified sound:
  tool validation chain, retain-on-failure, eviction-only-on-success, cache
  closure scope, strict version check, `memfs.rm` real (24 tool tests pass).

## Test-grounder evidence (commands actually run)

- Fail-without: 3 tests failed mid-session before the wiring/count updates
  (`toolTransform` 6→7, stand-down removal list, session-tool-names list),
  all pass after — the tests track the change. New suites import branch-only
  modules (`context/anchor`, `registerAnchorTool`), so they cannot pass
  without this change.
- `bun run test` on the 4 anchor-touched suites: 39/39 pass.
- `bun run check packages/core`: green (19 files, 187 tests).
- `bun run check packages/opencode-v2`: green (21 files, 198 tests).
- `bun run check packages/deepseek`: green (9 files, 77 tests).
- Root `bun run check`: green (71 files, 640 tests).
- Adversarial proof script: hostile summary without anchor header → resume
  section still recovers plan path + current entry from disk.
- `markdownlint-cli2` (repo config): 117 files, 0 issues.

## Resolution

All blocking (none) and should-fix items resolved and re-verified this
session. Committing the fix delta on `feat/compaction-anchor`; no push per
standing rules.
