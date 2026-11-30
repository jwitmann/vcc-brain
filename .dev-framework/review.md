# Review — Pi Tier-1 round 5 (threshold triggers with shaping)

## Scope (this session)

- `packages/pi/src/context-config.ts` — extended with `ratio` (0.8), `hardCapTokens` (250000), `compactOnComplete` (true), `compactFloorTokens` (32000), matching opencode defaults; all fail-loud on wrong types.
- `packages/pi/src/triggers.ts` (new) — `turn_end` → core `evaluateTrigger` "request" on host `getContextUsage()`; `agent_end` → "task-complete". A firing trigger calls `ctx.compact({ customInstructions })` — this is where Pi shaping actually lands (`CompactOptions.customInstructions` rides the self-requested compaction, bypassing the missing `session_before_compact` shaping return). Per-session `TriggerState` dedups repeat fires; reset on shutdown.
- `packages/pi/src/index.ts` — registers triggers; shutdown resets trigger + snapshot guards.
- `packages/pi/test/triggers.test.ts` (new) — 8 tests: instruction content, disabled silence, ratio fire with shaping payload, below-ratio silence + dedup, hard-cap fire, task-complete floor gate, null-usage silence, event registration.
- `packages/pi/test/context-trim.test.ts` — config expectations updated to the extended defaults; wrong-typed trigger options fail loud; trigger overrides accepted.
- `packages/pi/test/namespaces.test.ts` — events add `turn_end` + `agent_end`.
- Not in scope: brain updates/refresh, cross-session recall, verbatim compiler, Tier-1 spec — next rounds.

## Findings and resolutions

- `CompactOptions.customInstructions` (on `ctx.compact`, not on the before_compact result) is the shaping lever this host version actually offers — self-requested compactions carry Brain instructions; foreign/host compactions stay engine-"unknown" receipts from round 4. Both halves documented in-code.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| typecheck+tests | this round | green | `check.sh packages/pi`: 0 `error TS`, 7 files / 41 tests pass |
| fail-before | this round | proven | shaping-payload mutation (`compact()` w/o instructions): 1 failed / 40 passed; restored → 41 passed |

- Root `bun run check` re-runs before release.
