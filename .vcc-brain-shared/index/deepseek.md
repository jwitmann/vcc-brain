---
description: "@jwitmann/vcc-brain-deepseek Host plugin, commands, tests, and installable DeepSeek Harness bundle"
read_if: Working in packages/deepseek or changing the DeepSeek Harness adapter
---

# DeepSeek Harness Adapter

## Coverage

- `packages/deepseek/`

## Architecture

- The published package is a Cordis Host and Web Client plugin plus a DeepSeek Harness bundle whose patch mounts it under a stable row id.
- The Host runtime lazily renders and caches one complete Core preamble per live agent, contributes it through the asynchronous system-prompt assembly hook, skips the preamble section after unexpected render failures, and optionally registers the three Helper-backed VCC Brain commands when DeepSeek supplies its interactive command service.
- The package is an installable DeepSeek bundle whose stable patch row mounts the Host plugin in any compatible profile.

## `packages/deepseek/` Index

- `README.md` — Ditto.
- `package.json` — Published package, DeepSeek bundle metadata, compatibility peers, and build command.
- `cordis.patch.yml` — Bundle patch mounting the VCC Brain Host plugin (`vcc-brain`) and recall tool plugin under namespaced `vcc-brain-tool-recall` row id.
- `tsconfig.check.json` — Package check configuration.

### `src/`

- `index.ts` — Cordis Host plugin entrypoint, optional command binding, lazy Core preamble rendering, per-agent token meter and compaction service resolution (including preset isolate-realm services via `agentPresets.serviceFor`), and system-prompt assembly contribution.
- `client.js` — Web Client composer-dock availability indicator, registered through the browser module loader.
- `client.css` — Composer-dock indicator styling aligned with the Harness's static statistics pills.
- `commands.ts` — Hyphenated VCC Brain commands, instruction handoff, and cancellation.
- `agents.ts` — DeepSeek agent identity resolution (preset name, subagent class) and per-request guidance file loading.
- `tool.ts` — Durable-log recall/search tools and Helper-backed cross-session tools with per-call policy scrubbing.
- `config.ts`, `project-config.ts` — Profile/project config loading, including the merged `redact` block.
- `refresh.ts`, `brain-updates.ts` — Preamble refresh and brain-update reminder with required policy fingerprinting.
- `runtime.ts` — Per-session runtime state (`triggerState`, `pendingCompaction`, `triggerStashInFlight`, `compactNowAttempt` backoff-delegation marker, `vccBackendSeen`, compaction failure backoff, hydration) and shared runtime singleton.
- `pre-step.ts` — `dsh-compaction-vcc` `SETTINGS_NAMESPACE` service identity check and split enforcement (`task-complete` idle `compactNow` with non-fault abort handling, pressure `compactIfNeeded`, idle-only `/compact` fallback with `pendingCauses` cleanup).
- `events.ts` — Durable `session/event` observer (`triggerStashInFlight` tracking on `turn/end`, coexistence-aware trigger stashing, summary provenance and synchronous `pendingCauses` receipt attribution, `compactNowAttempt` error-end backoff delegation, refresh/backoff flags).
- `shaping.ts`, `utils.ts` — `purpose: "compaction"` `llm/stream` compaction prompt guidance append and shared `Result` helpers.

### `scripts/`

- `build.ts` — Bun ESM package build.

### `test/`

- `package.test.ts` — Host export, bundle mount and `vcc-brain-tool-recall`/`tool-recall` row-id collision survivor checks, Client indicator registration, per-agent rendering, diagnostic, and failure checks.
- `tool.test.ts` — Durable-log and cross-session tool output masking coverage.
- `commands.test.ts` — Command registration, agent instruction handoff, and cancellation checks.
- `agents.test.ts` — Agent identity resolution, class fallback, and per-request guidance coverage.
- `pre-step.test.ts`, `events.test.ts` — Idle `compactNow` task-complete delivery and non-fault outcomes, isolate-realm `agentPresets.serviceFor` integration, VCC pressure stand-down (`SETTINGS_NAMESPACE` and `provider` provenance), `triggerStashInFlight` chaining, and `pendingCauses`/receipt attribution and backoff cleanup coverage.
