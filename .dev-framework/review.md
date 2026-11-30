# Review — Pi remediation Phase 2: Q1 recall identity with checkpoint mappings

## Scope (this session)

Product code (Pi adapter, full peer-review battery + fail-before grounding):

- `packages/pi/src/checkpoint-map.ts` (new) — seq→source-entry mappings: `buildPiCheckpointMapping` (projection range mirroring host `prepareCompaction`, boundary after newest landed checkpoint, firstKept-bounded, reference-checked message-for-message, split-turn prefix included in compiled order), atomic `map.json` persistence, `buildPiRecallSpace` (mapped seqs + live tail after the mapped cut + fallback pure branch walk), `branchCheckpointSummaries`, `hasUnmappedVccCheckpoint` refusal gate. Previous-summary seq-1 marker points at the previous compaction entry by id (no ordinal chain, foreign first cuts map like own cuts) and renders as stripped plain text, never a checkpoint node.
- `packages/pi/src/compaction-compiler.ts` — `toPiSourcedNodes` as the single seq rule; `toPiCompactionNodes` delegates.
- `packages/pi/src/compaction-shaping.ts` — verbatim override persists the mapping (serialized per session via the runtime write queue), abstains mapping-only on divergence without blocking the override.
- `packages/pi/src/context-handler.ts` — recall/search tools resolve through the new space; `checkpoint` type resolves ordinals straight off the branch; seq/search refuse honestly on unmapped VCC cuts; trim path drops snapshot writes (omission writes stay serialized).
- `packages/pi/src/recall-snapshot.ts` — snapshot persistence deleted (`build`/`write`/`read`/`remember`, envelope, guard, Seen type, classifier); placed-event session constructors plus `resolve`/`recall`/`search` placed variants added; cleaners, events, and formats kept.
- `packages/pi/src/session-runtime.ts` — `snapshotSeen` map removed with its owner.
- Tests: `packages/pi/test/checkpoint-map.test.ts` (new, 19 tests: sourced-walk parity incl. raw-vs-cleaned spelling agreement, mapping build/shift/rejection incl. split-turn, store round-trip, pre-cut agreement, post-cut byte-for-byte B1 regression, honest gaps, fallback walk, search pointers, ordinals, unmapped gate, three tool-wiring tests incl. ordinal and refusal paths); `packages/pi/test/recall-snapshot.test.ts` (persistence tests removed, cleaner/resolve/search kept on direct cleaned input); `packages/pi/test/compaction-shaping.test.ts` (mapping persistence test added); `packages/pi/test/brain-gates.test.ts` (concurrent test asserts omission notices instead of snapshot file).

Docs (behavior-driven, covered by the product-code battery above plus Markdown lint):

- `.vcc-brain-shared/specs/pi/implementation.md` — session-record recall model, mapping persistence, stripped-marker invariant, honest gaps, unmapped-cut refusal, context-edit limitation, split-turn coverage.
- `docs/dev/pi-tier1-remediation.md` — Phase 2 completion + residual limitations.
- `.dev-framework/review.md` — this file, rewritten fresh for the session.

Not in scope: Phases 3–5 (trim pipeline, Helper sync, hardening).

## Findings and resolutions

Full battery on the working tree; every Blocking/Should-fix fixed except triaged items with evidence:

- Pattern (fresh report): no blocking. Removed exports verified zero-referenced (`readPiSnapshot`, `rememberPiSnapshot`, `writePiSnapshot`, `buildPiSnapshot`, `piSnapshotNeedsWrite`, `classifyPiSnapshotStore`, `PiSnapshotEnvelope`, `PI_SNAPSHOT_VERSION`, `snapshotRoot`, `snapshotSeen` — only opencode-v2's independent module remains). 3 should-fix: (1) dual manager types — fixed by exporting `PiRecallSessionManager` from checkpoint-map and extending it in `PiToolSessionManager`; (2) method-vs-branchEntries — answered with the one-line rationale in code (branch entries lack host-applied projection; only the session-manager method produces it); (3) dual checkpoint-text paths — resolved structurally (ordinals no longer use the space; marker invariant documented at the type and the space builder).
- Style (fresh report): no blocking. 2 should-fix fixed — parenthesized precedence, `for…of` accumulation, hoisted test imports. Notes adopted where cheap (test naming).
- Correctness (fresh report): 6 blocking, all fixed —
  - B1 (split-turn prefix excluded from mapping): fixed — `turnPrefixMessages` gated exactly like the override compile and concatenated into the reference check in compiled order.
  - B2 (dropped entries renumber later seqs): fixed — events carry explicit mapping seqs; gaps surface as core `missing` + `[seq N: not found]` entries, proven by the honest-gaps test.
  - B3 (messageIndex domains): fixed — build records per-entry filtered counts; resolve drops on count mismatch into an honest gap; analysis recorded that host-realizable entries always fan out to ≤1 non-system message per entry.
  - B4 (tail after newest compaction instead of mapped cut): fixed — tail starts at `firstKeptEntryId`; entries between a mapped cut and a newer unmapped cut are included in the tail with checkpoint tags intact (ordinals unaffected since ordinals bypass the space).
  - B5 (`checkpointOrdinal: 0` unresolvable): fixed structurally — marker references the previous compaction entry by id, no ordinal chain, no zero ordinal possible.
  - B6 (fallback plausible-but-wrong): fixed — `hasUnmappedVccCheckpoint` gate refuses seq/search when a VCC-framed checkpoint lacks a covering mapping; branch retention verified (getBranch keeps pre-cut entries, so single-cut fallback agrees by construction — pinned by test).
  - S1 (checkpoint text duplication): fixed structurally — ordinals resolve off-branch, space holds no checkpoint copies; marker strips tags by documented invariant.
  - S2 (compaction entries in range): answered — host empties older compactions' projected contribution; build walks projected messages (none for old cuts) and the reference gate pins it; resolve routes compaction entries to the summary path by type.
  - S3 (append race + dead ordinal): fixed — mapping appends run inside `runPiSessionSerialized`; append assigns the authoritative ordinal (single authority, dead precomputation removed).
  - S4 (reference gate unproven vs host): answered with evidence — host value imports are unresolvable at runtime (probed: module-not-found), so fixtures plus the fail-closed reference gate are the verification; host `prepareCompaction` flatMap semantics source-verified and quoted in code.
  - S5 (cleaner/compiler parity): fixed — raw-vs-cleaned spelling test added; it caught and corrected a wrong test expectation (reasoning consumes node seqs in both spellings).
  - Extra found during fix application: per-entry `entryMessageCount` advanced per node instead of per entry — fixed with boundary tracking before commit.
- Grounder: grounded — old-model reproduction (`bun -e`: post-cut snapshot `[checkpoint, tail]`, `recall seq 2` → "kept tail") proves the B1 failure mode; the new `seq-2` test restores "original answer" on the same checkpoint content. Package gate `bun run check packages/pi` exit 0 (14 files, 127 tests); root `bun run check` exit 0 (86 files, 785 tests).

## Review battery

- pattern-guardian: fresh report — no blocking; 3 should-fix (1 fixed, 2 answered in code).
- style-enforcer: fresh report — no blocking; 2 should-fix, both fixed.
- code-reviewer: fresh report — 6 blocking + 5 should-fix, all fixed or answered with evidence above.
- test-grounder: grounded (old-behavior reproduction vs new byte-for-byte test + full gates green, recorded above).

## Docs addendum (same session)

Spec + plan updates are behavior-driven (not docs-only): covered by the product-code battery above plus `lint:md` clean on the changed Markdown files.
