# Peer Review — OpenCode `mode: "vcc"` Retirement + Reference Coexistence Contract

Date: 2026-12-01
Scope: this session's retirement of the OpenCode v2 `contextManagement.mode: "vcc"` value to parsed-but-ignored (detection alone governs seam ownership, matching Pi) plus the new shared coexistence contract. No other packages touched. Prior sessions (template refresh `a88b671`, release `897f4de`) are out of scope and not re-run.

## Changed files (full paths)

Product code:

- `packages/opencode-v2/src/context-config.ts` — deleted `isFullContextMode`; `ContextManagementMode` type, `mode` field, and accept-`"full"`/`"vcc"`-reject-unknown validation retained (backward compat). Header comment documents parsed-but-ignored.
- `packages/opencode-v2/src/context.ts` — removed `fullMode` variable and snapshot gate; snapshot maintenance unconditional; threshold-compaction comment updated. Import narrowed to `toTriggerConfig`.
- `packages/opencode-v2/src/index.ts` — removed all three mode gates (setup-time detection, deferred re-check, hook/tool registration); full stack always registers, detection stands it down. Removed `isFullContextMode` import.
- `packages/opencode-v2/src/tool.ts` — comment only: removal-set note updated, no more "both modes" wording.

Tests:

- `packages/opencode-v2/test/context.test.ts` — vcc case rewritten: asserts snapshot file IS written, trim + compaction request fire (old code asserted no snapshot).
- `packages/opencode-v2/test/index.test.ts` — vcc case rewritten: listed engine + `mode: "vcc"` now stands down at setup (preamble hook only, warning toast), mirroring the full-mode stand-down test.
- `packages/opencode-v2/test/context-config.test.ts` — parse test renamed to state ignored-behaviorally; expectations unchanged (still parses, still stores).

Docs:

- `.vcc-brain-shared/specs/reference/coexistence.md` (new) — one-compactor-per-session, detection-over-declaration, per-harness signals, holster rule, receipt attribution, seam-only scope.
- `.vcc-brain-shared/catalog.md` — catalog entry for the new spec.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — stand-down section rewritten (no "full-mode session" / `"vcc"`-partitioning language); legacy-value paragraph added; anchor-tool sentence fixed to always-registers.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | agent-68 | reported | Clean: no leftover branches, matches Pi precedent, keeping the field is correct retention not a second way |
| code-reviewer | agent-70 | reported | Clean: balanced control flow, outer `enabled` gates dominate, `effectiveContextManagement` still used, no orphan tools |
| style-enforcer | agent-69 | reported → applied | 2 blocking (stray backtick, stale "full mode" sentence in opencode-v2 spec) → both fixed; docs-only fixes, no re-run needed |
| test-grounder | lead (inline) | reported | GROUNDED (evidence below) |

## Findings and resolutions

### Should-fix — resolved (style, docs only)

1. Stray leading backtick plus backticked `"vcc"` in the legacy-value paragraph rendered an unbalanced code span (first fix attempt left the leading backtick; `lint:md` MD038 caught it, second pass removed the whole broken span). Only `mode: "vcc"` stays in backticks; `lint:md` now green on 119 files.
2. Task-anchor sentence still said "registers in full mode" after the retirement removed modes. Reworded to always-registers with stand-down on detection.

### Notes (no action)

- `mode` in `ContextManagementConfig` is now write-only (parsed, stored, never read): intentional parsed-but-ignored retention, same as Pi. A debug log on receipt was suggested as optional follow-up; the header comment covers it.
- `readOption*` default args in `context-config.ts` pre-date this change and violate the explicit-null rule; out of scope, left alone.
- Residual `vcc` strings in opencode-v2 src are identifiers (tool names, `engine: "vcc"` receipts, detection fixtures), not mode branches.

## Grounding evidence

- Red: with `packages/opencode-v2/src` stashed (old code) and new tests in place, exactly the 2 rewritten vcc-mode tests fail (`context.test.ts`, `index.test.ts`); the other 22 pass. Stash popped, tree restored.
- Green: `bun run check packages/opencode-v2` — format clean, biome clean, 21 files / 200 tests pass. Direct `check.sh` rerun exit 0 (the one `bun run check` exit-1 was the known formatter self-heal flake with all stages green).
- `bun run lint:md` repo-wide covers the 3 changed/new markdown files: 0 issues.
