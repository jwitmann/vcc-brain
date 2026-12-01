# Peer Review — Remove `contextManagement.mode` Key Entirely

Date: 2026-12-01
Scope: this session's follow-up to `3944fbf`: the `contextManagement.mode` key is removed (not parsed-but-ignored) on both the OpenCode v2 and Pi adapters — no mode type, field, default, or validation; a stale key in an old config is an unknown key and is ignored. Prior commits (retirement `aa009a4`, removal `3944fbf`) are out of scope and not re-run; only the working-tree delta on top of `3944fbf` plus the committed `3944fbf` diff itself were reviewed.

## Changed files (full paths)

Product code:

- `packages/opencode-v2/src/context-config.ts` — deleted `ContextManagementMode` type, `mode` field, `mode: "full"` default, `readOptionString`/`failure` imports, mode read/validation/result. Header comment states the no-mode-key contract.
- `packages/opencode-v2/src/index.ts` — comment fix: legacy-"vcc"-parsed language replaced with no-mode-key wording.
- `packages/opencode-v2/src/tool.ts` — comment fix: removal-set note no longer references a parsed mode value.
- `packages/pi/src/context-config.ts` — deleted `PiContextManagementMode` type, `mode` field/default, mode check/result. Header comment states the no-mode-key contract.
- `packages/pi/src/index.ts` — comment fix: no-mode-key wording.
- `packages/pi/src/context-handler.ts` — comment fix: no-mode-key wording.
- `packages/pi/src/compaction-shaping.ts` — comment fix: no-mode-key wording.
- `packages/pi/src/triggers.ts` — comment fix: no-mode-key wording (plus restored `compact` all-optional line kept intact).

Tests:

- `packages/opencode-v2/test/context-config.test.ts` — full-block expectation drops `mode`; wrong-type block drops the `mode: "sometimes"` rejection case; new test proves a stale `mode: "vcc"` parses `ok:true` to a modeless value with no `mode` property.
- `packages/opencode-v2/test/index.test.ts` — old "invalid mode toasts" test replaced with "stale mode key is ignored, full stack registers" (7 tool transforms, no error toast); vcc stand-down test retitled to stale-key form.
- `packages/opencode-v2/test/context.test.ts` — `CONFIG` drops `mode: "full"`; vcc test retitled to stale-key form with an `as unknown as` cast for the out-of-type key.
- `packages/pi/test/context-trim.test.ts` — wrong-type block drops the `mode: "everything"` rejection case; new test proves a stale `mode: "vcc"` parses to a modeless value.
- `packages/pi/test/triggers.test.ts`, `packages/pi/test/compaction-shaping.test.ts` — titles renamed to stale-key form; stale-key fixtures kept to prove unknown-key tolerance.

Docs:

- `.vcc-brain-shared/specs/reference/coexistence.md` — "no mode key on any adapter" replaces parsed-but-ignored retention.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — stand-down paragraph drops the invalid-value sentence; legacy paragraph deleted (cross-session sentence kept).
- `.vcc-brain-shared/specs/pi/implementation.md` — shaping note and external-engines section rewritten modeless; verification line drops mode-ignored recall wording.
- `docs/harnesses/opencode-v2.md` — intro, engine-port, calls, coexistence, and config-bullet sections rewritten modeless (`mode` bullet deleted).
- `docs/harnesses/pi.md` — legacy paragraph replaced with no-mode-key sentence.
- `packages/pi/README.md` — legacy sentence deleted.
- `README.md` — feature bullet, options-comment, and pairing paragraph rewritten modeless; pairing paragraph tightened for coherence ("leave ours disabled; auto-stand-down is the backstop").

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | agent-71 | reported | Clean: no blocking findings; stale-key fixtures and `"mode" in` assertions intentional |
| code-reviewer | agent-72 | reported | Clean: no blocking findings; unknown-key tolerance verified by construction on both parsers |
| pattern-guardian | agent-73 | reported → applied | 8 stale mode-language sites outside the commit diff (5 Pi/2 OpenCode comments + README) → all fixed (see below) |
| test-grounder | lead (inline) | reported | GROUNDED (evidence below) |

## Findings and resolutions

### Should-fix — resolved (pattern-guardian; comments/docs only)

1. Stale "parsed but ignored / accepted by the parser" comments survived in `packages/opencode-v2/src/index.ts:142-143`, `packages/opencode-v2/src/tool.ts:35`, `packages/pi/src/index.ts:41-43`, `packages/pi/src/context-handler.ts:260-262`, `packages/pi/src/compaction-shaping.ts:146-147`, `packages/pi/src/triggers.ts:115-116` — all rewritten to no-mode-key wording. Two self-inflicted comment-flow breaks during the fix (dropped continuation lines in `context-handler.ts` and `triggers.ts`) caught on re-read and restored.
2. `README.md:25` and `README.md:92-95` still documented `"mode": "vcc"` partitioning — rewritten modeless, plus the pairing paragraph (line 144) tightened per the user's coherence request.
3. `packages/opencode-v2/test/context.test.ts` `CONFIG` still carried `mode: "full"` and the vcc test passed an untyped `mode: "vcc"` — field removed, stale-key case kept via `as unknown as` cast with retitled test and comment.

### Notes (no action)

- Deliberate behavior change: any `mode` value, including garbage like `"sometimes"`, is now silently ignored rather than failing loud (code-reviewer note). This is the stated intent; docs/specs match. Typo-adjacent keys were already silent.
- `readOptionString` in `packages/opencode-v2/src/options.ts` now has no in-tree callers (style-enforcer note) — left alone as a shared helper; removing it expands scope.
- `engine: "vcc"` receipt strings and CHANGELOG/history `vcc mode` references are engine-identity values and historical records, not config-key leftovers.
- `docs/dev/pi-tier1-remediation.md` history intentionally untouched.

## Grounding evidence

- Green: `bun run check packages/opencode-v2` — 21 files / 200 tests pass. `bun run check packages/pi` — 15 files / 163 tests pass. Root `bun run check` — 88 files / 849 tests pass. `bun run lint:md` — 0 issues in 119 files.
- Red (by construction, verified by parser reads, not a stash cycle): the new stale-key tests fail on the pre-removal parsers — old OpenCode rejected `mode: "sometimes"` (`ok:false`, so the ignored-key test fails) and old Pi echoed `mode: "vcc"` into the value (so the `"mode" in value === false` assertion fails). The removed rejection cases (`mode: "sometimes"`/`"everything"` fail-loud) likewise fail on the new parsers by design.
