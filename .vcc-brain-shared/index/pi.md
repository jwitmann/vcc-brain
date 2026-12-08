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

### `packages/pi/test/`

- `commands.test.ts` - Three instruction-based commands, prompt handoff, and collision coverage.
- `index.test.ts` - Preamble, failure, session reset, and footer lifecycle coverage.
- `agents.test.ts` - Agent identity resolution, class fallback, and per-event guidance coverage.

### `packages/pi/scripts/`

- `build.ts` - Clean single-entry JavaScript bundle build with Pi runtime packages externalized.
