# Peer Review — Claude Code Upstream-VCC Tier-1 Path Doc plus Staleness Fixes

Date: 2026-12-01
Scope: docs-only. This session added one design record and fixed two stale shared-brain descriptions. No product code, no tests, no config changed. Prior review artifacts (e.g. the `contextManagement.mode` removal review) are out of scope and not re-run.

## Changed files (full paths)

Docs:

- `.vcc-brain-shared/specs/claude-code/upstream-vcc.md` — new design record: the Tier-1 option for the Claude Code adapter when upstream VCC (lllyasviel/VCC) is installed alongside it. Covers the Tier-2 ceiling, the upstream skill-based mechanism, the skill-directory detection signal (`recall` + `searchchat` minimum, fail-closed), VCC-aware preamble behavior with `vcc` receipt attribution, non-goals, Codex transfer status (pattern transfers, no Codex-side signal exists), and open questions. No implementation scheduled.
- `.vcc-brain-shared/catalog.md` — catalog entry for the new `claude-code/upstream-vcc.md` spec, plus a staleness fix: the Pi entry claimed "Tier 2 — no compaction/recall" while `specs/pi/implementation.md` specifies Tier 1 with shaped compaction and per-session/cross-session recall. Rewritten to Tier 1.
- `.vcc-brain-shared/vcc-brain.md` — staleness fix in Overview: "The MVP supports OpenCode and Pi" plus a five-package list that omitted the Codex and Claude Code adapters. Rewritten to the Tier 1 / Tier 2 split with all seven workspace packages (`core`, `helper`, `opencode-v2`, `pi`, `deepseek`, `codex`, `claude-code`). Tier claims verified against `README.md` (Tier 1: OpenCode V2, DeepSeek, Pi; Tier 2: Codex, Claude Code) and `packages/*/package.json` names.

## Review battery

Docs-only change: per the docs cadence, the full specialist battery (style-enforcer, test-grounder, code-reviewer, pattern-guardian) does not apply — there is no product code to ground or audit. The cadence is markdown lint on the changed files plus this recorded scope and result.

| Check | Scope | Result |
|-------|-------|--------|
| `bun run lint:md` | repo-wide (120 files, includes all three changed files) | 0 issues |

## Findings and resolutions

1. Stale Pi tier in catalog (found while writing the new spec's catalog entry): `catalog.md` described Pi as Tier 2 with no compaction/recall, contradicting `specs/pi/implementation.md` "Feature Scope (Tier 1)". Fixed in the same edit pass; description now mirrors the implementation's scope line.
2. Stale Overview in shared instructions (found via the same contradiction): the "MVP supports OpenCode and Pi" sentence and five-package list predated the Codex and Claude Code adapters. Fixed; package names verified against `packages/*/package.json`, tier split verified against `README.md:52-59`.
3. `upstream-vcc.md` internal consistency: detection section cites the coexistence contract's detection-over-declaration rule, behavior section stays preamble-only (no host changes, matching the Tier-2 architecture), and the Codex transfer section matches `specs/codex/implementation.md` (no Codex-side upstream engine exists; Codex caveats untouched). Lint-clean.
