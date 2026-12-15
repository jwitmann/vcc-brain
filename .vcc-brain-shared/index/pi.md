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
- `context-handler.ts`, `search-sessions.ts` - Same-session recall/search/restore and cross-session tools with per-call policy scrubbing.
- `recall-snapshot.ts` - Snapshot recall/search over placed Pi messages with pre-truncation scrubbing.
- `compaction-compiler.ts`, `compaction-shaping.ts` - Checkpoint compiler config and compaction override with policy-scrubbed entries.
- `context-trim.ts`, `checkpoint-map.ts` - Context trimming and checkpoint mapping.
- `context-config.ts`, `brain-config.ts` - Preamble and agent policy config loading, including the `redact` block.
- `refresh.ts`, `session-runtime.ts`, `triggers.ts` - Preamble refresh, session runtime, and trigger wiring.

### `packages/pi/test/`

- `commands.test.ts` - Three instruction-based commands, prompt handoff, and collision coverage.
- `index.test.ts` - Preamble, failure, session reset, and footer lifecycle coverage.
- `agents.test.ts` - Agent identity resolution, class fallback, and per-event guidance coverage.
- `checkpoint-map.test.ts`, `compaction-shaping.test.ts` - Tool output masking and checkpoint scrubbing coverage.

### `packages/pi/scripts/`

- `build.ts` - Clean single-entry JavaScript bundle build with Pi runtime packages externalized.
