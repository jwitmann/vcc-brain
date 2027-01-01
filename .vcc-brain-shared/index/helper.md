---
description: "@jwitmann/vcc-brain-helper source and template map"
read_if: Working in packages/helper or changing setup, status, guides, Git, or index lint
---

# VCC Brain Helper Index

## Guidelines

- Index all files and directories covered by this subindex.
- If a directory is large or low-value, only index the directory; do not list every file.
- For each entry, provide a concise description of contents; do not provide descriptions for generic files like package.json or configs: describe with "Ditto".
- **Maintain when files or layout in this area change.**

## Coverage

- `packages/helper/`

## Architecture

- `@jwitmann/vcc-brain-helper` is the published Node-compatible installer and coordinator for harness adapters, deterministic VCC Brain setup, memory checks, status, guides, Git integration, explicit upgrades, and Project Index linting.
- Services use a namespace containing `Interface`, `Service`, and `layer`; service identifiers follow `@jwitmann/vcc-brain-helper/<service-name>`.

## `packages/helper/` Index

- `README.md` — Published npm landing page with installation, command summary, side effects, and documentation links
- `tsconfig.check.json` — Package-scoped source typecheck configuration

### `packages/helper/scripts/`

- `build.ts` — Clean bundled Node CLI build with external source map

### `packages/helper/src/`

- `index.ts` — Effect Node runtime entrypoint, production layers, process context capture, output, and exit status
- `cli.ts` — Injectable CLI Effect with subcommand validation, descriptive help, legacy guide no-ops, and operational-command routing
- `npm-registry.ts` — Small npm registry service for resolving concrete latest package versions
- `output.ts` — Shared borderless plaintext table rendering
- `filesystem.ts` — Effect filesystem operations, private-directory enforcement, symlink-safe listing, and typed failures
- `git.ts` — Effect child-process based global ignore configuration and tracked Private file detection
- `lint.ts` — Effect Path/FileSystem recursive Project Index checks and safe structured lint findings
- `templates.ts` — Typed in-package template registry used by init and guide commands
- `redact-policy.ts` — Project `redact` block reader shared by recall-cross excerpts and the `preamble` command that Tier-2 adapters inject
- `project-config.ts` — First-readable project config text shared by the redact and peer readers
- `utils.ts` — CLI context, output result, formatting, and generic utilities
- `update.ts` — Explicit upgrade installation-channel detection, version comparison, and timeout behavior

#### `packages/helper/src/templates/`

- `user/vcc-brain.ts` — User VCC Brain Instructions seed variable
- `user/setup.ts` — User Instructions setup guide variable
- `project/vcc-brain.ts` — Private or Shared VCC Brain Instructions seed variable
- `project/config.ts` — Disabled-by-default project `config.json` scaffold template with stock thresholds and opt-in switches
- `project/setup.ts` — Project Brain setup guide variable
- `project/index-setup.ts` — Project Index setup and refresh guide variable
- `project/shared-readme.ts` — Introductory Project Shared README variable

### `packages/helper/test/`

- `cli.test.ts` — Temporary-filesystem command routing, memory check, guide, status, initialization, lint, and preamble masking integration coverage
- `redact-policy.test.ts` — Project `redact` block reading, fallback, and precedence coverage
- `recall-cross-*.test.ts` — Cross-session query/recall masking, scope, sync, and CLI coverage (the fsync-heavy suite runs under `test:sqlite`)
- `telemetry-dsh.test.ts`, `telemetry-opencode.test.ts`, `telemetry-pi.test.ts`, `telemetry.test.ts` — Offline DSH surface-fold, OpenCode SQLite, and Pi tree/context-edit/compaction `cache-step` harvesting, multi-frame zstd, `image/offload`, read-only/index-plan pinning, cross-store dedupe, failure-skip, and `telemetry harvest` CLI routing/validation coverage
- `install-update.test.ts` — Adapter installation, Helper version checks and explicit Bun/npm upgrades, release-age override, channel fallback, and failure coverage
- `npm-registry.test.ts` — Latest-version response decoding and typed registry failure coverage
- `filesystem.test.ts` — Live temporary-filesystem path and symlink inspection, text I/O, non-overwriting writes, and recursive listing coverage
- `git.test.ts` — Configured and fallback global ignore plus tracked Private file coverage
- `lint.test.ts` — Recursive checks and independent main-index title enforcement coverage
- `templates.test.ts` — Embedded template reads and setup-guide seed coverage
- `output.test.ts` — Borderless plaintext table rendering coverage
- `utils.test.ts` — Error, comparison, record, and CLI failure utility coverage
- `mocks/git-runner.ts` — Minimal reusable `GitRunner` service layer factory

#### `packages/helper/src/commands/`

- `common.ts` — Shared command-layer filesystem failure rendering, subprocess execution, and safe optional-file inspection

##### `commands/install/`

- `codex.ts` — Helper-managed npm marketplace, Codex CLI installation, and installed/enabled verification
- `claude-code.ts` — Registers the repository marketplace and delegates npm plugin installation, refresh, and enabled-state verification to Claude
- `opencode-v2.ts` — Default `install opencode` CLI package installation, explicit `opencode-v2` alias, and optional `opencode-vcc-compaction` engine co-install
- `pi.ts` — Pi CLI package installation through its unversioned npm package spec, and optional `pi-tuck` engine co-install
- `deepseek.ts` — Independent native DeepSeek `web`/`desktop` or single `--profile <name>` installation and outcome reporting, optional `dsh-compaction-vcc` co-install, and non-`web`/`desktop` `baseUrl` takeover caution
- `vcc-engine.ts` — Shared VCC engine package names, install flags, skipped-hint, and result-line rendering for the three co-installs
- `preamble.ts` — Canonical core-backed preamble rendering for harness adapters
- `upgrade.ts`, `version.ts` — Explicit Helper upgrade and read-only update check output

##### `commands/memory/`

- `check.ts` — Full concurrent partition load validation, diagnostics, and exit-code policy

##### `commands/user/`

- `common.ts` — Shared User Instructions display path
- `status.ts` — User Instructions presence and size status
- `init.ts` — User Instructions non-overwriting initialization and User Setup guide output with embedded seeds

##### `commands/project/`

- `common.ts` — Shared project partition roots and core file paths
- `status.ts` — Project partition, non-index freeform content, Git ignore, and tracking status
- `init.ts` — Private initialization, existing-Shared README inspection, Git ignore configuration, and Project Setup guide output

##### `commands/index/`

- `init.ts` — Private and Shared main Project Index presence and setup guide output
- `lint.ts` — Structured lint finding rendering and exit-code policy

##### `commands/telemetry/`

- `dsh.ts` — Read-only DSH `session.v4.jsonl.zstd` surface fold and per-step `cache-step` harvester with per-node memoization, `image/offload` projection, Core `normalizeDshParts` block normalization, and shared numeric/epoch/model-key helpers
- `opencode.ts` — Read-only OpenCode `session_message`/`session_part` SQLite `cache-step` harvester with index-only queries, per-DB atomic typed skips, cross-DB session deduplication, and pure part grouping/normalization helpers
- `pi.ts` — Read-only Pi v3 JSONL `cache-step` harvester replaying active `parentId` branch, compaction/`firstKeptEntryId` context, `context_edit`, Core `normalizePiBaselines` (`convertToLlm`/`bashExecution`/sectioned system mapping) and Core `piCurrentToolsSignature` (`getCurrentTools` replay) shared with Pi live emitter, with per-entry memoization
- `harvest.ts` — `telemetry harvest` command dispatching `--harness dsh|opencode|pi` with per-harness default roots, writing `cache-step` JSONL to `--out`, and rendering count/skip summaries

##### `commands/recall-cross/`

- `query.ts` — Read-only cross-session keyword query and session restore over already-indexed turns, peer scope, per-project masking, and detached background refresh kicks
- `index.ts`, `store.ts` — Index command entry point (PID single-flight lock, throttled background kick), DSH mtime/size sync gate, and sqlite storage layer
- `dsh.ts`, `opencode.ts`, `pi.ts` — Per-harness session ingest into the shared index, including the recall-tool self-pollution guard
- `peers.ts` — Mutual-peer scope resolution
- `*.test.ts` — Index, sync, scope, masking, and CLI coverage (the fsync-heavy suite runs under `test:sqlite`)
