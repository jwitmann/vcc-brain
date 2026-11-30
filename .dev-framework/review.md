# Review — Pi remediation Phase 1: session runtime, Brain gates, serialization

## Scope (this session)

Product code (Pi adapter, full peer-review battery + fail-before grounding):

- `packages/pi/src/session-runtime.ts` (new) — one generation-aware owner for all per-session state: epoch, Brain availability, refusal marks, trigger/refresh/snapshot/verbatim maps, write queue. Helpers: `piSessionID`/`piSessionDir` fail-closed accessors, `ensurePiBrainRefusal` (silent best-effort, exactly-once), `runPiSessionSerialized` (per-session FIFO, rejection-isolated, self-draining).
- `packages/pi/src/index.ts` — runtime creation/threading, per-event generation guard with stale-continuation early return, Brain availability from fresh renders only (cache-served events keep the prior mark), fail-closed refresh construction via session helpers, fresh `initialized` threaded through the refreshed commit plus availability update.
- `packages/pi/src/context-handler.ts` — `maybeTrimPiContext` takes runtime, fails closed without Brain availability (refusal receipt), serializes snapshot+trim writes; removed module map + `resetPiSnapshotSeen`.
- `packages/pi/src/triggers.ts` — `maybeRequestCompaction` takes runtime, Brain gate + refusal, runtime-owned dedup state; removed module map + `resetPiTriggerState`; fixed unused import.
- `packages/pi/src/refresh.ts` — `maybeRefreshPiPreambleAndRemind` takes runtime, disabled-check precedes gate (disabled stays silent), bypass consumed while either feature is on, availability cleared on proven-unloaded fresh renders; `markPiRefreshPending` takes runtime; removed module map + `resetPiRefreshState`.
- `packages/pi/src/compaction-shaping.ts` — handlers take runtime, Brain gates + refusals on both seams, runtime-owned verbatim map; removed module map + `resetPiVerbatimSessions`.
- Tests: `packages/pi/test/session-runtime.test.ts` (new: availability, refusal-once, reset scoping, serialization order/rejection/isolation), `packages/pi/test/brain-gates.test.ts` (new: trim refusal-once, trim proceeds, concurrent serialization), `packages/pi/test/index.test.ts` (stale-render race, uninitialized-Brain end-to-end), `packages/pi/test/triggers.test.ts`, `packages/pi/test/refresh.test.ts` (runtime threading, no-Brain silence, availability clearing), `packages/pi/test/compaction-shaping.test.ts` (runtime threading, no-Brain refusal).

Docs (markdown-lint cadence only):

- `.vcc-brain-shared/specs/pi/implementation.md` — generation guard, runtime ownership, Brain gates + refusal receipts, serialized writes, extended verification bullet.
- `docs/dev/pi-tier1-remediation.md` — Phase 1 completion + residual-limitation note.
- `.dev-framework/review.md` — this file, rewritten fresh for the session.

Not in scope: Phases 2–5 (recall identity, trim pipeline, Helper sync, hardening).

## Findings and resolutions

Full battery on the working tree; every Blocking/Should-fix fixed except two triaged non-applicable items with evidence:

- Pattern (fresh report): 1 blocking — inlined `EMPTY_BRAIN_UPDATE_ACTIVITY_STATE` duplicate in `session-runtime.ts`; fixed by spreading the canonical core const. 2 should-fix — global-epoch over-invalidation and session-blind pending coalescing; both answered with design comments (factory-global preamble cache makes the epoch global by construction; single-active-session model documented). Noted the refresh reorder as seen/intended.
- Style (fresh report): no blocking. 2 should-fix, both fixed — hoisted `node:fs/promises` imports and `Promise.withResolvers` in `index.test.ts`.
- Correctness (fresh report): 6 blocking-class, 4 fixed, 2 triaged non-applicable —
  - Fixed: `ensurePiBrainRefusal` now try/catch (unhandled rejection in trigger/compaction paths); refresh construction routed through `piSessionID`/`piSessionDir` with skip-on-null (was abort-on-no-session); `initialized` threaded through `renderFresh` into the refreshed commit + availability mark (was hardcoded true); proven-unloaded fresh renders clear availability (stale-true cache gap for the refresh-enabled path).
  - Triaged, not changed: (a) rejected-`pending` poisons later events — pre-existing shape pinned by the "aborts every affected call" test, deliberate fail-closed (an unknown-Brain render must not inject); changing it would alter abort semantics beyond Phase 1 scope. (b) Serialized writes run to completion across shutdown — intentional best-effort idempotent stores, documented in code; the epoch guard covers the render cache only.
  - Residual limitation (reported to user): with refresh disabled, a mid-session Brain deletion stays marked available until a fresh render proves otherwise — no per-event disk re-read by design; refresh-enabled setups self-heal. Owned by Phase 3/5.
- Grounder: grounded — new gate/stale/serialization tests fail on stashed old sources (extra runtime arg ignored, old code proceeds) and pass on new; `session-runtime` unit tests are new-module behavior pins. Package gate `bun run check packages/pi` exit 0 (13 files, 110 tests); per-commit siblings `packages/core` (196) and `packages/opencode-v2` (200) exit 0; root `bun run check` exit 0 (85 files, 768 tests).

## Review battery

- pattern-guardian: fresh report — 1 blocking fixed, 2 should-fix answered in code comments, no blocking.
- style-enforcer: fresh report — 2 should-fix, both fixed, no blocking.
- code-reviewer: fresh report — 4 blocking fixed, 2 triaged non-applicable with evidence, no outstanding blocking.
- test-grounder: grounded (stash fail-before + full gates green, recorded above).

## Docs addendum (same session)

Spec + plan updates are behavior-driven (not docs-only): covered by the product-code battery above plus `lint:md` clean on the changed Markdown files.
