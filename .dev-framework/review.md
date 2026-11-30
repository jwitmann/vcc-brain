# Review — Pi remediation Phase 3: trim pipeline, hydration, backoff, vcc mode

## Scope (this session)

Product code (Pi adapter, full peer-review battery + fail-before grounding):

- `packages/pi/src/session-runtime.ts` — hydration (`hydrated` set, `ensurePiSessionHydrated` merging trim/compact markers + refusals from receipts with live-wins, old-shape `tokens===removed` trim lines skipped), persisted compaction-failure backoff (`lastCompactionFailure`, `piShouldSuppressCompactionRequest` with 10-min cooldown then `dedupDeltaTokens` growth rule, `recordPiCompactionFailure`/`clearPiCompactionFailure` over core `failure-backoff` slots), global reset clears both new collections.
- `packages/pi/src/triggers.ts` — per-event hydration, no fired marker on sync dispatch failure (retry next event), cooldown suppression before dispatch, unshaped `context.compact(undefined)` in `vcc` mode, try/catch around `getContextUsage`, failed-dispatch comment corrected to the void-return signature.
- `packages/pi/src/compaction-shaping.ts` — `vcc`-mode override holster, backoff record on `session_compact_failed` regardless of the enabled switch (usage-gated, try/catch reads), backoff clear above the enabled gate on `session_compact`, mapping append serialized per session, `piStateRoots().base` replaces the stillborn `piBackoffRoot` helper (which never existed as an export — caught by review, fixed by removal).
- `packages/pi/src/context-handler.ts` — trim gated on host-reported pressure via core `exceedsThresholds` (unknown usage skips), receipt `tokens` = pre-trim estimate with trigger kind by passing leg, hydration before the Brain gate, `registerPiContextManagement(pi, config)` with `isFullPiContextMode` gating recall/search registration (read_omitted always registers).
- `packages/pi/src/index.ts` — async factory (host-awaited per Pi docs), startup mode read with full-on-unreadable default.
- Tests: `triggers.test.ts` (failed-dispatch retry, unshaped vcc request, hydration dedup/restart, old-receipt non-seeding, backoff suppress/clear), `session-runtime.test.ts` (suppression math incl. cooldown boundaries), `brain-gates.test.ts` (below-threshold skip, unknown-usage skip, pre-trim estimate receipt, refusal-hydration single line), `compaction-shaping.test.ts` (vcc holster + no mapping file, backoff record/clear), `checkpoint-map.test.ts` (registration split both modes), `index.test.ts` (awaited factory), `namespaces.test.ts` (async capture + hermetic HOME).

Docs (behavior-driven, covered by the product-code battery plus Markdown lint):

- `.vcc-brain-shared/specs/pi/implementation.md` — hydrated runtime state, pressure-gated trim with estimate receipts, backoff-gated triggers, failure bookkeeping placement, `vcc`-mode/external-engine section replacing the stale Tier-2 "Potential Compaction Source", behavioral notes, verification bullets.
- `packages/pi/README.md`, `docs/harnesses/pi.md` — `vcc`-mode paragraph each.
- `docs/dev/pi-tier1-remediation.md` — Phase 3 completion + residuals.
- `.dev-framework/review.md` — this file, rewritten fresh for the session.

Not in scope: Phases 4–5 (Helper sync, hardening).

## Findings and resolutions

Full battery on the working tree; every Blocking/Should-fix fixed except triaged non-applicable items with evidence:

- Pattern (fresh report): 1 blocking — `session_compact_failed` comment/code contradiction (comment claimed record-when-off, code gated on enabled); fixed by removing the gate (bookkeeping, not a feature), matching the opencode mirror. 3 should-fix — (a) `piBackoffRoot` never defined (latent export gap my own edits introduced): removed entirely in favor of `piStateRoots().base`; (b) boolean-trap registration param: now takes `Pick<PiContextManagementConfig, "mode">` with the `isFullPiContextMode` check at the decision point; (c) pre-change trim receipts poison hydration: old-shape lines (`tokens===removed`, the only writer ever set them equal) are skipped when seeding, pinned by test. Notes verified: cross-session tools live outside opencode's `CONTEXT_MANAGEMENT_TOOL_NAMES` (read from source: read_omitted/prune/recall/search/anchor only), so Pi keeping them in `vcc` mode conforms; async factory explicitly host-awaited (Pi docs: "If the factory returns a Promise, Pi awaits it"); compact argless call valid (`options?` all-optional).
- Style (fresh report): 1 blocking — `gateContext(tokens = 95000)` default arg; now required with explicit call sites. No should-fix.
- Correctness (fresh report): 4 blocking, all fixed —
  - Global reset leaked `hydrated`/`lastCompactionFailure`: both cleared in the global branch now.
  - Failed-handler enabled gate (same as pattern blocking above): gate removed.
  - Async compact failure vs unconditional marker: `compact(options?): void` cannot reject — sync throws are the only dispatch failure (marker correctly withheld); async failures surface via `session_compact_failed` (recorded). Comment updated with this evidence; no `onError` wiring (cancel/error ambiguity, opencode doesn't wire it either).
  - Async factory registration race: answered with host documentation (Pi awaits the promise before `session_start`); no unhandled early events possible.
  - 4 should-fix: (a) old receipts — fixed via the `tokens===removed` skip + test; (b) trigger label at exact boundary — no change with evidence (ternary mirrors `requestCandidates` order: ratio default, hard-cap only when strictly over; the label always names a passing leg); (c) clear-above-enabled — fixed; (d) bare `getContextUsage` — try/catch in triggers and the failed handler.
  - Notes: suppression math verified identical to opencode (incl. `>=` growth edge); hydration merge live-wins verified; trim-gate edges (window 0, null usage, exact thresholds) verified; vcc-mode surface split complete (refresh/reminder verified shaping-free — preamble re-render + nudge only); hydration tests assert the receipt file exists pre-hydration; old snapshot comment fragment removed from the serializer docs.
- Grounder: grounded — new gate/hydration/backoff/mode tests fail without the change (gate logic, marker behavior, suppression math, and registration split are all new behavior with no pre-change equivalent; the B1 repair from Phase 2 remains the central fail-before datum). Package gate `bun run check packages/pi` exit 0 (14 files, 143 tests); per-commit siblings `packages/core` (196) and `packages/opencode-v2` (200) exit 0; root `bun run check` exit 0 (86 files, 801 tests, lint:md clean).

## Review battery

- pattern-guardian: fresh report — 1 blocking fixed, 3 should-fix (2 fixed, 1 answered with source evidence), no blocking.
- style-enforcer: fresh report — 1 blocking fixed, no should-fix.
- code-reviewer: fresh report — 4 blocking fixed, 4 should-fix (3 fixed, 1 answered with evidence), no outstanding blocking.
- test-grounder: grounded (new-behavior tests + full gates green, recorded above).

## Docs addendum (same session)

Spec, README, harness guide, and plan updates are behavior-driven (not docs-only): covered by the product-code battery above plus `lint:md` clean (118 files, 0 issues).
