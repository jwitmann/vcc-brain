---
description: "@jwitmann/vcc-brain-pi source map"
read_if: Working in packages/pi or changing Pi extension behavior
---

# VCC Brain Pi Index

## Coverage

- `packages/pi/`

## Architecture

- `@jwitmann/vcc-brain-pi` is the published Pi extension adapter. Pi owns extension discovery and supplies its runtime peer packages; the adapter bundle owns VCC Brain core.

## `packages/pi/` Index

- `README.md` - Published npm landing page with installation, runtime behavior, commands, status, and native updates.
- `package.json`, `tsconfig.check.json` - Ditto.

### `packages/pi/src/`

- `index.ts` - Factory-local preamble injection, recovery and fatal handling, and Pi footer lifecycle.
- `agents.ts` - Pi agent identity resolution (headless runs, child sessions) and per-event guidance file loading.
- `commands.ts` - Native VCC Brain command registration and agent instruction delivery.
- `context-handler.ts`, `search-sessions.ts` - Shared per-project feature `config.json` loader (per-event memo) and redact policy loader, same-session omission restore and retention pruning, recall/search tools, runtime-artifact `pi-tuck` detection and active-loadout holster, and cross-session tools with policy scrubbing.
- `recall-snapshot.ts` - Recall/search resolution and rendering over placed branch-space messages with pre-truncation scrubbing.
- `recall-projection.ts`, `compaction-shaping.ts` - Pi recall node projection helpers for branch-walk spaces, and compaction lifecycle receipts with pending-request TTL attribution and backoff (no `session_before_compact` override).
- `context-trim.ts`, `checkpoint-map.ts` - Outputs-only trim with size floor and `pi-tuck` clip-marker skip, and read-only legacy checkpoint mapping / branch-walk recall space builders.
- `cache-step.ts` - Log-only live `cache-step` telemetry: two-phase `context_with_system` capture (with `contextWithSystemSeen` latch deferring two-phase hosts from `context` exit capture and `context` exit fallback on single-phase `0.85.x`) via shared Core `normalizePiBaselines` and `piCurrentToolsSignature`, honest unknown `toolsSignature: null` (`toolsChanged: null` on later steps) on `0.85.x` `context` fallback without `system` records, assistant `message_end` consume-once pairing (non-assistant `message_end` never consumes pending), sequential `message_end` `appendReceipt` to `piStateRoots(...).receiptRoot` with post-`written.ok` `lastBaseline` advance and silent write failures, `epoch` guards, and pure void observers (`context_with_system` and `message_end` always return `undefined`).
- `context-config.ts`, `brain-config.ts` - `contextManagement` and flat `brainUpdates`/`preambleRefresh`/`agents`/`redact` block parsers and project-config loaders.
- `refresh.ts`, `session-runtime.ts`, `triggers.ts` - Preamble refresh, per-session runtime state (trigger dedup, pending compaction requests, timestamps, `piTuckPresent`, plus live `cache-step` `cacheStepState` map with `piSessionCacheStepState` accessor cleared on `resetPiSessionRuntime` and `contextWithSystemSeen` host capability latch kept across resets), and safe post-settle idle compaction triggers.

### `packages/pi/test/`

- `commands.test.ts` - Three instruction-based commands, prompt handoff, and collision coverage.
- `index.test.ts` - Preamble, failure, session reset, live project-config reload (`settings.json` ignored), and footer lifecycle coverage.
- `agents.test.ts` - Agent identity resolution, class fallback, and per-event guidance coverage.
- `checkpoint-map.test.ts`, `recall-projection.test.ts` - Legacy mapping readers and branch-walk recall space plus tool output redaction coverage, and Pi recall node projection coverage.
- `compaction-shaping.test.ts`, `triggers.test.ts` - Compaction lifecycle receipts and pending TTL parity, `pi-tuck` detection and loadout holster coverage, and safe post-settle idle trigger dispatch/dedup/backoff coverage.
- `context-trim.test.ts`, `trim-store.test.ts` - Size-floor and `pi-tuck` clip-marker candidate filtering and omission-store persistence coverage.
- `brain-config.test.ts`, `brain-gates.test.ts` - Project feature `config.json` block parsing/loading, flat error labels, primary-over-legacy precedence, non-reading of `settings.json`/`PI_CODING_AGENT_DIR`, and Brain-gated trim receipts.
- `session-runtime.test.ts`, `namespaces.test.ts` - Session runtime hydration/backoff state and registration namespace non-collision coverage (exact registered event list including `context_with_system` and `message_end`; decision events still forbidden).
- `cache-step.test.ts` - Live `cache-step` end-to-end coverage through `operatorPi` on both single-phase (`context` exit) and two-phase (`context_with_system`) simulated hosts: 19-key schema and receipt path, prefix/system/tool comparisons, `null` vs `0` counters, `modelKey` fallback, skip/consume-once rules, non-assistant `message_end` non-consumption, pending overwrites and `session_shutdown`/epoch resets, config/Brain/unavailable gates, silent EISDIR write-failure isolation, multi-session isolation and privacy, hydration non-seeding, and namespace/preamble non-interference.

### `packages/pi/scripts/`

- `build.ts` - Clean single-entry JavaScript bundle build with Pi runtime packages externalized.
