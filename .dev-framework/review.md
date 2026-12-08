# Review artifact — cross-adapter per-agent preamble overrides (2026-12-08)

## Scope (this session)

Core contract (`@jwitmann/vcc-brain-core/agent-policy`):

- `packages/core/package.json` — one added line: `"./agent-policy"` export-map entry
- `packages/core/src/agent-policy.ts` — new shared contract: policy shape, base-threaded map parser, ordered-key resolve with `default`-entry fallback, guidance combine/section/file-resolution with budget, project-field merge helper
- `packages/core/src/agent-policy.test.ts` — new: 24 tests (parse/resolve/combine/section/file-resolve/merge, budgets, defaults)

OpenCode V2 adapter (agent-ID keying, setup-time guidance):

- `packages/opencode-v2/src/agent-config.ts` — rewritten as a thin core façade (option/block parsing, single-key resolve)
- `packages/opencode-v2/src/guidance.ts` — new: setup-time guidance resolution per agent and section composition
- `packages/opencode-v2/src/index.ts` — preamble hook resolves policy per `event.agent`, gates context/refresh/reminder, appends resolved guidance
- `packages/opencode-v2/src/project-config.ts` — `agents` block merged via shared core helpers
- `packages/opencode-v2/test/agent-config.test.ts` — rewritten wrapper tests
- `packages/opencode-v2/test/guidance.test.ts` — new: file loading, section tagging, agent selection
- `packages/opencode-v2/test/index.test.ts` — new: opt-out, guidance-only, and default-entry injection cases
- `packages/opencode-v2/test/project-config.test.ts` — merge assertions updated to the 4-field policy shape

DeepSeek adapter (preset-or-class keying, per-request guidance):

- `packages/deepseek/src/agents.ts` — new: defensive agent-identity probes (preset, origin, parent, lineage)
- `packages/deepseek/src/config.ts` — `agents` in profile config and project merge via shared core helpers
- `packages/deepseek/src/index.ts` — assemble hook resolves policy per agent, gates section/refresh/reminder, appends resolved guidance
- `packages/deepseek/test/agents.test.ts` — new: identity resolution cases
- `packages/deepseek/test/config.test.ts` — new: agents block parse cases
- `packages/deepseek/test/package.test.ts` — new: end-to-end opt-out, guidance-only, default-entry, and unresolvable-guidance cases
- `packages/deepseek/test/project-config.test.ts` — new: agents merge and per-block fallback cases

Pi adapter (class keying, per-event guidance):

- `packages/pi/src/agents.ts` — new: `--no-session`/header-lineage identity and policy resolution
- `packages/pi/src/brain-config.ts` — `parsePiAgentsBlock` (fail-loud) plus loader `agents` field
- `packages/pi/src/index.ts` — context handler resolves policy per event, gates render/refresh/prepend, guidance-only path
- `packages/pi/src/refresh.ts` — `maintenance` field gates the brain-update reminder per agent
- `packages/pi/test/agents.test.ts` — new: identity, policy, and guidance cases
- `packages/pi/test/brain-config.test.ts` — new: agents block and loader cases
- `packages/pi/test/index.test.ts` — new: subagent opt-out, guidance-only, and default-entry cases
- `packages/pi/test/refresh.test.ts` — maintenance suppression case; options helper updated

Shared contracts and maps (docs-only, `lint:md` cadence):

- `.vcc-brain-shared/specs/reference/implementation.md` — new agent-scoped preamble policy contract section; Last Updated bumped
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — agents key-space, setup-time files, merge rule
- `.vcc-brain-shared/specs/deepseek/implementation.md` — agents key-space, per-request files; Last Updated bumped
- `.vcc-brain-shared/specs/pi/implementation.md` — agents class keying, per-event files; Last Updated bumped
- `.vcc-brain-shared/specs/codex/implementation.md` — policy N/A note (no hook identity); Last Updated bumped
- `.vcc-brain-shared/specs/claude-code/implementation.md` — policy N/A note (no compose identity); Last Updated bumped
- `.vcc-brain-shared/index/core.md` — `agent-policy.ts` entries
- `.vcc-brain-shared/index/deepseek.md` — `agents.ts` entries
- `.vcc-brain-shared/index/opencode-v2.md` — `guidance.ts` entries, `agent-config` refresh
- `.vcc-brain-shared/index/pi.md` — `agents.ts` entries

Not in scope: `packages/pi/src/session-runtime.ts` appeared in an earlier gate candidate list from an exploratory edit that was fully reverted; the final tree does not touch it.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | ses_dab4f6f72ffebvzlMaWDBCyO8J | reported → applied | 1 Should-fix (opencode merge duplicated the core idiom) resolved by routing both adapters through `resolveProjectField`; 2 Notes resolved (hasGuidance pre-check removed in the deepseek restructure; split core import merged). Consolidation itself ruled sound: harness-specific identity and lifecycle-split resolution are legitimate, no second way to do a thing remains. |
| code-reviewer | ses_dab4f6f71ffeeBXJPHVf04NacP | reported → applied | 1 Should-fix (real bug: DeepSeek injected an empty section when guidance resolved empty) fixed by gating on resolved text, plus regression test. 1 Note (warn-once key collision) fixed with resolved-path keys. No Blocking. Prior findings verified holding in the final tree. |
| style-enforcer | ses_dab4f6f6effe5Apt303yNb6Ahu | reported → applied | 1 Should-fix (split core import in deepseek entrypoint) fixed by merging; everything else confirmed clean. |
| test-grounder | inline (lead) | grounded | Fail-before plus gates below. |

Earlier core-only rounds (pattern-guardian/code-reviewer/style-enforcer `ses_dab6e79…`, code-reviewer/style-enforcer `ses_dab6a496…`) were superseded by scope growth; every one of their findings was applied before the final battery (joined-length budget, absent-path copy, required base params, TDZ ordering, unhandled-rejection guard, default-entry fallback).

## Verification

- `bunx vitest run packages/core/src/agent-policy.test.ts` → 24 passed
- fail-before: module stashed → suite fails, exit 1; opencode old src → 7 failures; deepseek old src → suite import error; restored → all pass
- `bun run check packages/core` → exit 0 (23 files, 232 tests)
- `bun run check packages/opencode-v2` → exit 0 (23 files, 226 tests)
- `bun run check packages/deepseek` → exit 0 (10 files, 93 tests)
- `bun run check packages/pi` → exit 0 (16 files, 175 tests)
- `bun run check` (root) → exit 0 (93 files, 934 tests, 0 clones, format/lint/tsc clean)
- `bun run lint:md` → 0 issues in 120 files
