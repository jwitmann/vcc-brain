# Review — compaction anchor (2026-11-29 session, branch `feat/compaction-anchor`)

## Scope

Product code + docs. Deterministic task-anchor channel for VCC compaction
(spec: `.vcc-brain-shared/specs/compaction-anchor.md`):

- Core: `packages/core/src/context/anchor.ts` (new: `anchorSet`/`anchorGet`/
  `anchorClear`, `renderAnchorView`, `renderAnchorResumeSection`, deepened
  record guard, line sanitization), `anchor.test.ts` (new, 8 tests),
  `compaction.ts` (`anchorView` field + verbatim rule), `compaction.test.ts`
  (explicit nulls + 2 new tests), `preamble-v1/v2.ts` (resume tenet line),
  `package.json` (`./context/anchor` export).
- OpenCode adapter: `src/anchor.ts` (new: `stageAnchor`/
  `consumeStagedAnchor`/`loadSessionAnchor`, retain-on-write-failure),
  `compaction.ts` (consume in hook, `onAnchorWritten` eviction callback),
  `preamble.ts` (anchor resume section via shared core renderer),
  `tool.ts` (`vcc-brain-anchor` stage/clear producer tool),
  `runtime.ts` (`PendingAnchor` as `Omit<AnchorRecord, ...>`),
  `index.ts`/`refresh.ts` (stateDirectory + cache eviction wiring),
  tests (`anchor.test.ts` new incl. retain-on-failure; preamble resume
  tests; tool stage/clear test; updated counts/removal list).
- DeepSeek: `shaping.ts` (explicit `anchorView: null`, byte-identical).
- Docs: new `compaction-anchor.md` spec, catalog entry, opencode-v2
  `implementation.md` Task Anchor binding section.

## Cadence applied

Full battery: pattern-guardian, style-enforcer, code-reviewer as parallel
subagents on `main...HEAD`, then fixes, then re-run of affected scopes.
Markdown lint on changed docs.

## Findings and resolutions

- Pattern (no blocking): `PendingAnchor` duplicated core shape → resolved
  as `Omit<AnchorRecord, "version" | "session_id" | "written_at">`.
- Style blocking: multi-line `AnchorClearError` return → extracted named
  `AnchorClearError` union. Style blocking (rejected with evidence):
  H1/H2 in spec vs H3 rule — sibling specs (`commands.md`, `preamble.md`,
  `index-staleness.md`) all use H1/H2; established convention wins.
- Style should-fix: hand-built preamble section duplicated core renderer →
  resolved with core-owned `renderAnchorResumeSection`.
- Code-reviewer should-fix, all resolved: (1) no producer / no clear
  caller → new `vcc-brain-anchor` agent tool (stage/clear); (2)
  consume-then-write lost staged data on failure → delete only on success,
  retain + receipt warn otherwise (locked by test); (3) unsanitized staged
  strings forge lines → `sanitizeAnchorLine` at render; (4) shallow guard
  vs `renderAnchorView` assumptions → full element-type validation; (5)
  preamble cache staleness with refresh off → `onAnchorWritten` eviction
  callback wired to `cache.delete`.

## Verification

- `bun run check packages/core`: green (19 files, 187 tests).
- `bun run check packages/opencode-v2`: green (21 files, 198 tests).
- `bun run check packages/deepseek`: green (9 files, 77 tests).
- Root `bun run check`: green (71 files, 640 tests).
- Adversarial proof script: hostile summary without anchor header →
  resume section still recovers plan path + current entry from disk.
- `markdownlint-cli2` (repo config): 117 files, 0 issues.

## Resolution

All blocking and should-fix items addressed and re-verified. No open
findings. Ready to commit on `feat/compaction-anchor`; no push per
standing rules.
