# Review — compaction anchor (2026-11-29 session, branch `feat/compaction-anchor`, third pass)

## Scope

Product code + docs. Deterministic task-anchor channel for VCC compaction.
Every file changed this session, one full path per entry:

- `.dev-framework/review.md`
- `.vcc-brain-shared/catalog.md`
- `.vcc-brain-shared/specs/compaction-anchor.md`
- `.vcc-brain-shared/specs/opencode-v2/implementation.md`
- `.vcc-brain/specs/working-state.md`
- `packages/core/package.json`
- `packages/core/src/context/anchor.test.ts`
- `packages/core/src/context/anchor.ts`
- `packages/core/src/context/compaction.test.ts`
- `packages/core/src/context/compaction.ts`
- `packages/core/src/context/store.ts`
- `packages/core/src/prompts/preamble-v1.ts`
- `packages/core/src/prompts/preamble-v2.ts`
- `packages/core/src/utils.ts`
- `packages/deepseek/src/shaping.ts`
- `packages/opencode-v2/src/anchor.ts`
- `packages/opencode-v2/src/compaction.ts`
- `packages/opencode-v2/src/index.ts`
- `packages/opencode-v2/src/preamble.ts`
- `packages/opencode-v2/src/refresh.ts`
- `packages/opencode-v2/src/runtime.ts`
- `packages/opencode-v2/src/tool.ts`
- `packages/opencode-v2/test/anchor.test.ts`
- `packages/opencode-v2/test/compaction.test.ts`
- `packages/opencode-v2/test/index.test.ts`
- `packages/opencode-v2/test/preamble.test.ts`
- `packages/opencode-v2/test/tool.test.ts`

Notes: `.vcc-brain/specs/working-state.md` is git-ignored (private session
notes, not committable; covered here). `packages/core/src/context/store.ts`
has zero diff vs main (verified `git diff main...HEAD --name-only`); it is
listed only because the session tracker named it — no change to review.

What each file carries: new core anchor module + tests (`anchor.ts`,
`anchor.test.ts`); shaping `anchorView` field + tests (`compaction.ts`,
`compaction.test.ts`); resume tenet line in each preamble version
(`preamble-v1.ts`, `preamble-v2.ts`); shared `isStringArray` export
(`utils.ts`); export-map entry (`package.json`); explicit anchor nulls
(`shaping.ts`, `compaction.test.ts` DEPS); adapter staging/consumption/
resume (`opencode-v2/src/anchor.ts`, `compaction.ts` with `onAnchorWritten`,
`preamble.ts` via core `renderAnchorResumeSection`, `index.ts` cache
eviction + tool registration, `refresh.ts` passthrough, `runtime.ts`
`PendingAnchor` as `Omit<AnchorRecord, ...>`, `tool.ts`
`vcc-brain-anchor` stage/clear tool); adapter tests (`anchor.test.ts`,
`compaction.test.ts`, `index.test.ts`, `preamble.test.ts`, `tool.test.ts`);
new spec + catalog entry (`compaction-anchor.md`, `catalog.md`); binding
section + date bump (`opencode-v2/implementation.md`).

## Cadence applied

No code changed since the second pass (tree was clean at `97cc211`; this
pass touches only this artifact). Per the gate's reuse rule, the second-pass
specialist reports stand without re-run: style-enforcer, pattern-guardian,
code-reviewer (final: no blocking, no should-fix). Test-grounder evidence
below is the recorded command output, not re-run.

## Findings and resolutions (carried from the second pass, all resolved)

- Style/pattern: `isStringArray` duplicated in `tool.ts` vs core → single
  export from core `utils.ts`, reused in tool + `isAnchorRecord` (cast-free,
  dot access).
- Style: `as` casts in the anchor tool → narrowed `unknown` locals + guards.
- Style: untyped test helpers → annotated return types.
- Rejected with evidence: `let sequence` in `tool.ts` (pre-existing, untouched);
  H1/H2 spec headings (all sibling specs share the convention).
- Pattern: `PendingAnchor` duplication resolved; single render ownership;
  tool registration matches sibling conventions.
- Code-reviewer: validation chain, retain-on-failure, eviction-only-on-success,
  cache closure, version check, `memfs.rm` — all sound.

## Test-grounder evidence (commands actually run, second pass)

- 3 tests failed mid-session before wiring/count updates, pass after.
- Anchor-touched suites: 39/39 pass.
- `bun run check packages/core`: green (19 files, 187 tests).
- `bun run check packages/opencode-v2`: green (21 files, 198 tests).
- `bun run check packages/deepseek`: green (9 files, 77 tests).
- Root `bun run check`: green (71 files, 640 tests).
- Adversarial proof: hostile summary without anchor header → resume recovers
  plan path + current entry from disk alone.
- `markdownlint-cli2` (repo config): 117 files, 0 issues.

## Resolution

No open findings. Commits `e7dab5d` + `97cc211` on `feat/compaction-anchor`;
no push per standing rules. Only this artifact changes in this pass.
