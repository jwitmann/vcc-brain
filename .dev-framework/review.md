# Review — Pi Tier-1 round 4 (compaction observation + receipts)

## Scope (this session)

- `packages/pi/src/compaction-shaping.ts` (new) — `session_compact` observation with `CompactReceipt` (engine `"unknown"`, mapped trigger, `summarized` from `compactionEntry.tokensBefore`) when enabled; fully silent when disabled. No `session_before_compact` registration.
- Key seam finding (verified against installed Pi 0.85.1 types + pi-tuck 1.11.1 source): `SessionBeforeCompactResult` is only `{ cancel?, compaction? }` — there is **no shaping return** on this host version (`customInstructions` belongs to the tree-navigation result; `event.customInstructions` is the operator's own `/compact` text). The opencode shaped-summary path has no host lever here; the verbatim `compaction` lever needs the VCC region compiler ported to Pi shapes (later round). An earlier mid-round draft returning `customInstructions` failed typecheck (TS2769), which surfaced the finding — the draft was replaced, not patched.
- `packages/pi/src/index.ts` — registers `registerPiCompactionShaping`.
- `packages/pi/test/compaction-shaping.test.ts` (new) — 3 tests: cause mapping, disabled silence, enabled unknown-engine receipt with trigger + summarized.
- `packages/pi/test/namespaces.test.ts` — events now include observation-only `session_compact`; coexistence test reframed (pi-tuck owns the `session_before_compact` decision seam, which stays untouched; sharing `session_compact` is observation, not collision).
- Not in scope: deterministic verbatim override (needs compiler port + seq alignment), triggers, brain updates/refresh, cross-session recall — next rounds.

## Findings and resolutions

- Read opencode-v2 `compaction.ts` + core `compaction.ts`/`triggers.ts` first; `DEFAULT_BRAIN_PATHS` order noted for the future shaping round (core `buildCompactionPrompt` defaults already cover the omission-store recovery rule Pi needs).
- Receipt honesty: `summarized` uses the host-reported `tokensBefore`, not a local estimate; `summaryTokens: null` (host summarizes, adapter never sees it).

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| typecheck+tests | this round | green | `check.sh packages/pi`: 0 `error TS`, 6 files / 31 tests pass |
| fail-before | this round | proven | engine mutation (`unknown` → `shaped`): 1 failed / 30 passed; restored → 31 passed |

- Root `bun run check` re-runs before release.
