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

- `index.ts` — Cordis Host plugin entrypoint, optional command binding, lazy Core preamble rendering, per-agent token meter, compaction, and active tool-result pruner resolution (including preset isolate-realm services via `agentPresets.serviceFor` and task-complete preset-engine affinity via `composedPreset`/`compositionInventory`), and system-prompt assembly contribution.
- `client.js` — Web Client composer-dock availability indicator, registered through the browser module loader.
- `client.css` — Composer-dock indicator styling aligned with the Harness's static statistics pills.
- `commands.ts` — Hyphenated VCC Brain commands, instruction handoff, and cancellation.
- `agents.ts` — DeepSeek agent identity resolution (preset name, subagent class) and per-request guidance file loading.
- `tool.ts` — Durable-log recall/search tools and Helper-backed cross-session tools with per-call policy scrubbing.
- `config.ts`, `project-config.ts` — Profile/project config loading, including the merged `redact` block and context-management knobs (`compactFloorTokens`, `compactTailReserveTokens`, `compactMinSpanTokens`, `prune*` knobs).
- `refresh.ts`, `brain-updates.ts` — Preamble refresh and brain-update reminder with required policy fingerprinting.
- `runtime.ts` — Per-session runtime state (`triggerState`, `pendingCompaction`, `triggerStashInFlight`, `compactNowAttempt` backoff-delegation marker, `vccBackendSeen`, compaction failure backoff, active prune in-flight/growth/failure-backoff fields, live `cache-step` pending/baseline/`seq`/notice fields with cross-version backfill, hydration) and shared runtime singleton.
- `pre-step.ts` — `dsh-compaction-vcc` `SETTINGS_NAMESPACE` service identity check and split enforcement (`task-complete` idle `compactNow` with preset-engine-affinity gating, non-fault abort and narrow non-shrink-refusal handling without failure backoff, genuine-fault `fired` rollback plus failure backoff, pressure `compactIfNeeded`, idle-only `/compact` fallback with `pendingCauses` cleanup).
- `events.ts` — Durable `session/event` observer (`triggerStashInFlight` tracking on `turn/end`, pre-trigger active pruning and post-prune remeasurement, coexistence-aware trigger stashing gated for `task-complete` by the minimum compactable-span floor, summary provenance and synchronous `pendingCauses` receipt attribution with dispatch-estimate `summarized` on non-`manual` receipts, `compactNowAttempt` error-end backoff delegation, refresh/backoff flags, chained live `cache-step` emitter slot).
- `cache-step.ts` — Log-only live `cache-step` telemetry: agent-loop `llm/stream` baseline capture (`isAgentLoopRequest` gate, shared Core `normalizeDshParts` block normalization, marked-only clear-first pending slot) and once-per-step `assistant/message` pairing with `assistant/attempt`/`turn/end` pending cleanup, pre-`await` baseline commit, FIFO receipt write chain, and per-session write-failure notice budget.
- `prune.ts` — Opt-in active tool-result pruning module-private gate predicate (threshold/floor, in-flight guards, retry growth band, in-memory failure cooldown), synchronous host `toolResultPruner.pruneSession` execution and post-prune measurement, and `prune` receipt payload construction.
- `shaping.ts`, `utils.ts` — `purpose: "compaction"` `llm/stream` compaction prompt guidance append and shared `Result` helpers.

### `scripts/`

- `build.ts` — Bun ESM package build.

### `test/`

- `package.test.ts` — Host export, bundle mount and `vcc-brain-tool-recall`/`tool-recall` row-id collision survivor checks, Client indicator registration, per-agent rendering, diagnostic, and failure checks.
- `tool.test.ts` — Durable-log and cross-session tool output masking coverage.
- `commands.test.ts` — Command registration, agent instruction handoff, and cancellation checks.
- `agents.test.ts` — Agent identity resolution, class fallback, and per-request guidance coverage.
- `pre-step.test.ts`, `events.test.ts` — Idle `compactNow` task-complete delivery and non-fault outcomes, isolate-realm `agentPresets.serviceFor` integration, VCC pressure stand-down (`SETTINGS_NAMESPACE` and `provider` provenance), `triggerStashInFlight` chaining, `pendingCauses`/receipt attribution and backoff cleanup, `turn/end` active pruning ordering/gates/publication-boundary/compaction-reset/receipt-write-failure coverage.
- `events-prune-race.test.ts` — Gate-blocked `appendReceipt` interleaving regression: a compaction cut landing during prune receipt I/O never has its post-cut `lastEstimate` or cleared `pendingCompaction` overwritten.
- `cache-step.test.ts` — Live `cache-step` round-trip/19-key schema, prefix/middle-cut/system/tools deltas, `null` vs `0` counters, `modelKey` preference/fallback, skip/consume-once semantics, `seq` replay guard, retry overwrite, non-loop/purpose and refresh-only/project-off/Brain-unavailable/stale gates, decision/hydration isolation, interleaved session isolation, interleaved write commit-before-await and FIFO disk order, per-session write-failure budget, part normalization, and legacy runtime backfill.
- `prune.test.ts` — Active pruning gate thresholds/guards/growth/cooldowns through `maybePruneToolResults`, bound pruner execution and `prune` receipt payloads/fault isolation, and `apply`-level pruner resolution tiers.
- `config.test.ts`, `project-config.test.ts` — Profile and project config defaults, fail-loud validation (including `pruneToolResults`/`pruneThresholdRatio`/`pruneFloorTokens`), and per-block merge/fallback coverage.
