# Review — DSH failure-backoff persistence (2026-11-29 session, branch `feat/compaction-anchor`)

## Scope

DSH port of the persisted compaction-failure backoff (OpenCode port landed
earlier on this branch: commits `70147fa`, `ef1e20d`, `fe718b8`). The DSH
adapter had the identical restart hole — three in-memory-only stamp sites —
now persisted through the shared core `session-slot` KV. Every file changed
in this pass, one full path per entry:

- `.dev-framework/review.md`
- `.vcc-brain-shared/specs/compaction-anchor.md`
- `.vcc-brain-shared/specs/deepseek/implementation.md`
- `.vcc-brain-shared/specs/opencode-v2/implementation.md`
- `packages/deepseek/src/events.ts`
- `packages/deepseek/src/pre-step.ts`
- `packages/deepseek/src/runtime.ts`
- `packages/deepseek/test/events.test.ts`
- `packages/deepseek/test/pre-step.test.ts`

What each file carries: `persistCompactionFailure` helper (disk write,
staleness re-check, memory stamp, receipt-channel fallback) + disk
hydration when memory holds none (`runtime.ts`); the two pre-step stamp
sites (command failure, dispatch throw) awaiting the helper behind
stale-generation guards (`pre-step.ts`); error-branch persist and
success-branch disk clear with delivery comment (`events.ts`); isolated
tmp-dir arming tests + persist/hydrate/restart-survival coverage, with the
three pre-existing arming tests moved off the shared state dir after they
polluted sibling tests through real-fs disk writes
(`test/events.test.ts`, `test/pre-step.test.ts`); backoff-persistence
paragraph + date (`specs/deepseek/implementation.md`); shared-slot
backing-path correction (`specs/compaction-anchor.md`); backoff
persistence paragraph (`specs/opencode-v2/implementation.md`, committed
earlier this session).

## Cadence applied

Full battery on this pass's diff, all reports fresh (none reused):
style-enforcer, pattern-guardian, code-reviewer. No blocking findings
remain. Docs changes (three spec files) took the docs cadence instead of
specialists: `bun run lint:md` clean, scope and result recorded here.

## Test-grounder evidence (commands actually run)

- Fail-before: the new persistence behavior initially broke 4 pre-existing
  `events.test.ts` trigger tests (`ratio pressure stashes intent`, `pressure
  cause wins`, `task-complete still fires`, `per-session meter`). Cause:
  real-fs test pollution — the pre-existing `compaction/end.error` test
  armed a disk record for `session-test` in the shared `/tmp` state dir,
  and the new hydration seeded it into later tests. Proven pre-existing
  suite green on a clean tree (`git stash`: 77/77), broken with the change,
  fixed by isolating all arming tests to per-test `mkdtemp` dirs.
- Fail-before (parallel-file variant): `events.test.ts` passed alone
  (17/17) while the full file set failed — the polluter was
  `pre-step.test.ts` command-failure/throw tests sharing the same
  session id and state dir across workers. A third arming site
  (`a command-reported failure arms the backoff`) was found by auditing
  every `compaction/end` + failure-kind test site and isolated too.
- Pass-after: `bun run check packages/deepseek` green (9 files, 82 tests:
  77 pre-existing + 5 new). `packages/core` (198) and `packages/opencode-v2`
  (200) unchanged green.
- Full root `bun run check` result recorded at commit time below.

## Findings and resolutions (all resolved)

- Code-reviewer Blocking: stale-generation sibling mutations after the
  persisting await (`pendingCompaction = null` at both pre-step sites and
  the events error branch) could wipe a live generation's fresh intent.
  Fixed: `isDshStale(deps)` re-check after each await, skip the clear when
  stale. The `finally { compactionInFlight = false }` stays unconditional
  by reasoning, not oversight: check-then-set on the flag is synchronous
  (no await between test and set), so a live attempt cannot be in flight
  through this flag while a stale attempt is finishing — and leaving the
  flag set would block the live generation forever.
- Style Should-fix: `failureBackoffClear` import out of alphabetical order
  in `events.ts`. Fixed (now leads the core group).
- Code-reviewer Should-fix (`now` is dispatch time, not failure time):
  declined with evidence. `maybeEnforceCompaction` documents explicit clock
  injection (`now` param, no default args); smuggling `Date.now()` into the
  stamp would violate that convention for a skew (attempt duration) that is
  noise against the ten-minute cooldown. The events error branch already
  uses `Date.now()` per that file's convention; both are failure-adjacent.
- Code-reviewer Should-fix (stale early-return skips the success receipt):
  resolved by comment, not code. Every live setup holds its own event
  subscription, so the live generation processes the same `compaction/end`
  and writes the receipt; a torn-down generation never reaches the handler.
- Code-reviewer Notes: receipt path confirmed independent of
  `lastCompactionFailure` (safe ordering); `persistCompactionFailure`
  cannot reject (`failureBackoffSet` resolves internally, and every caller
  sits under an existing `.catch`); hydration tie-break (live wins, disk
  seeds only `null`) converges correctly.
- Pattern-guardian: `persistCompactionFailure` is a justified new addition
  (3 stamp sites, byte-identical semantics — inline copies would be drift);
  the ~6-line hydration port must live per-adapter (own runtime map,
  own staleness predicate); per-test `mkdtemp` matches the `anchor.test.ts`
  precedent and is the correct neighbor (memfs is for golden trees).
- Style Should-fix (test `mkdtemp`/`try`-`finally` repeated ~9x, `expectOk`
  unwrapper): declined with evidence. No shared test-utils module exists
  in this repo and per-file explicit setup/teardown matches the existing
  test style; the duplication is 4 lines of boilerplate, cheaper than a
  new abstraction the next reader must learn.

## Resolution

No open findings. Root `bun run check` green at review time (73 files,
658 tests). DSH change uncommitted at review time; commit follows. No push
per standing rules.
