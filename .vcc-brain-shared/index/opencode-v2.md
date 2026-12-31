---
description: "@jwitmann/vcc-brain-opencode-v2 source map"
read_if: Working in packages/opencode-v2 or changing OpenCode V2 preamble injection
---

# VCC Brain OpenCode V2 Index

## Coverage

- `packages/opencode-v2/`

## Architecture

- `@jwitmann/vcc-brain-opencode-v2` uses V2's Promise plugin API, injects one immutable rendered preamble per session through the model-boundary context hook, registers VCC Brain commands through command transforms, leaves updates to OpenCode 2, and provides RPC-backed readiness, partition status, refresh, and notification TUI parity.

## `packages/opencode-v2/` Index

- `package.json`, `tsconfig.check.json` — Ditto
- `README.md` — V2 package purpose, installation, core behavior, and V1 separation

### `packages/opencode-v2/src/`

- `index.ts` — V2 plugin definition, context-hook preamble injection, and command wiring
- `server.ts` — Local-directory server entrypoint for the built development package
- `id.ts` — Canonical plugin ID with a build-time override for development installation
- `commands.ts` — V2 command transforms and instruction prompt admission without adapter-side Helper execution
- `notifications.ts` — Typed server-to-TUI status method and notification event contract
- `preamble.ts` — Core-backed immutable per-session preamble loading and caching
- `agent-config.ts` — Adapter-idiom façade over the shared core agents contract: option/block parsing and single-key resolution
- `guidance.ts` — Setup-time agent guidance file loading and tagged section composition
- `tool.ts` — Omission restore/prune tools, task anchor tool, and cross-session tools (no per-session checkpoint recall/search tools) with policy scrubbing on model-bound replies
- `compaction.ts` — Prompt-shaped backstop compaction hook (`buildCompactionPrompt` instructions plus anchor consume and `shaped` receipts; never overrides `event.result`)
- `refresh.ts`, `refresh-config.ts`, `brain-updates.ts`, `brain-updates-config.ts` — Preamble refresh and brain-update reminder with required policy fingerprinting
- `context.ts`, `context-config.ts`, `options.ts` — Context hook deps, context management config, and shared option parsing
- `cache-step.ts` — Live `cache-step` outbound context capture and `session.step.ended` pairing (log-only receipts, catalog `cacheTtlMs` lookup, replay dedup)
- `project-config.ts` — Project file config loading, including the merged `redact` block
- `redact-config.ts` — Adapter-idiom façade over the shared core `redact` block parser
- `events.ts`, `runtime.ts`, `anchor.ts`, `provider-detect.ts` — Event wiring, runtime state, task anchor consume, and identity/tool-only external compaction engine detection (never path-based)
- `tui.tsx` — Per-refresh RPC status client (survives host reconnect), connecting/readiness and partition UI, idle refresh, and notification listener
- `utils.ts` — Generic result type and constructors

### `packages/opencode-v2/test/`

- `index.test.ts` — Plugin setup, command registration, and context injection coverage
- `agent-config.test.ts` — Adapter-idiom option extraction and core-backed parsing coverage
- `guidance.test.ts` — Guidance file loading, section tagging, and agent selection coverage
- `commands.test.ts` — User-command preservation, instruction content, and prompt admission coverage
- `preamble.test.ts` — Session immutability and policy-flip cache invalidation coverage
- `tool.test.ts` — Same-session and cross-session tool output masking coverage
- `compaction.test.ts` — Shaped-only backstop compaction prompt, anchor consumption, receipt attribution, and no-snapshot coverage
- `cache-step.test.ts` — Live `cache-step` capture/pairing, TTL parsing, null-vs-zero counters, replay dedup, gate isolation, and decision-parity coverage
- `redact-config.test.ts`, `project-config.test.ts`, `project-config-setup.test.ts` — Adapter-idiom `redact`/project parsing coverage
- `tui.test.ts` — Status display, slot registration, toasts, idle refresh, reconnect client swap, and initial home location coverage

### `packages/opencode-v2/scripts/`

- `build.ts` — Server and Solid-transformed TUI JavaScript bundle build
