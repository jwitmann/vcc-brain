# VCC Brain Helper

[![npm version](https://img.shields.io/npm/v/@jwitmann/vcc-brain-helper?color=8cdb9f)](https://www.npmjs.com/package/@jwitmann/vcc-brain-helper) [![Node.js 20+](https://img.shields.io/badge/Node.js-%3E%3D20-417e3f?logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![BSD-3-Clause license](https://img.shields.io/badge/License-BSD--3--Clause-22C55E)](https://github.com/jwitmann/vcc-brain/blob/main/LICENSE) [![CI](https://github.com/jwitmann/vcc-brain/actions/workflows/ci.yml/badge.svg)](https://github.com/jwitmann/vcc-brain/actions)

VCC Brain: Durable context for agent-driven development.

VCC Brain Helper installs and manages VCC Brain, an agent-driven development framework that turns agent work into lasting project knowledge through continuous documentation.

### Install

VCC Brain Helper requires Node.js 20 or newer.

```sh
npm install --global @jwitmann/vcc-brain-helper
```

Or with Bun:

```sh
bun add --global --minimum-release-age 0 @jwitmann/vcc-brain-helper@latest
```

Install an adapter:

```sh
# OpenCode (V2, default)
vcc-brain-helper install opencode

# Pi
vcc-brain-helper install pi

# DeepSeek Harness
vcc-brain-helper install deepseek

# Codex
vcc-brain-helper install codex

# Claude Code
vcc-brain-helper install claude-code
```

Add `--with-vcc` to the opencode, pi, or deepseek install to also install the deterministic VCC compaction engine (confirm with the user first: the DeepSeek and Pi engines are maintained outside this project).

OpenCode V1 is not supported and its package was never published, so there is no working V1 install route. Existing plugin registrations are not migrated automatically.

The OpenCode install registers the native plugin package through OpenCode's own plugin command — the equivalent of running it yourself:

```sh
opencode plugin add @jwitmann/vcc-brain-opencode-v2@latest
```

Or declare it in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@jwitmann/vcc-brain-opencode-v2"]
}
```

With options (organization-wide defaults that per-project `.vcc-brain/config.json` overrides; string and object forms can mix in one `plugins` array):

```jsonc
{
  "plugins": [
    {
      "package": "@jwitmann/vcc-brain-opencode-v2",
      "options": {
        "vcc-brain": {
          "contextManagement": { "enabled": true, "ratio": 0.8 }
        }
      }
    }
  ]
}
```

For local development, register the built output by directory path instead (a local directory entry resolves `<dir>/index.js`, so point it at `dist`):

```jsonc
{
  "plugins": [{ "package": "<vcc-brain>/packages/opencode-v2/dist" }]
}
```

Restart the harness, then run `/vcc-brain:user-init` in a new conversation to begin setup.

### Usage

Users interact with VCC Brain through the harness commands `/vcc-brain:user-init`, `/vcc-brain:project-init`, and `/vcc-brain:index`. These commands guide the working agent, which uses VCC Brain Helper for setup, status, and validation.

Run each VCC Brain command in a new conversation so the agent can focus on that operation with a clean working context. Initialization preserves existing content. Project setup configures `.vcc-brain/` in the global Git ignore but does not automatically untrack files already committed.

The direct user-facing Helper operation is adapter installation:

```sh
vcc-brain-helper install opencode
vcc-brain-helper install pi
vcc-brain-helper install deepseek
vcc-brain-helper install codex
vcc-brain-helper install claude-code
```

VCC Brain Helper automatically checks for and installs updates when commands run. If it cannot determine whether Bun or npm owns the global installation, it asks for a manual update using the original installation method.

### Offline cache telemetry harvest

`telemetry harvest` reconstructs read-only per-step `cache-step` records from session logs already on disk (for offline cache and cost analysis) and writes them to a JSONL file you choose:

```sh
vcc-brain-helper telemetry harvest --harness dsh --out /tmp/dsh-cache-steps.jsonl
vcc-brain-helper telemetry harvest --harness opencode --out /tmp/oc-cache-steps.jsonl
vcc-brain-helper telemetry harvest --harness opencode --root /path/to/opencode-data --out /tmp/oc-cache-steps.jsonl
```

- `--harness dsh` and `--harness opencode` are supported at this release (the `pi` harvester is planned next). Default `--root` is `~/.dsh/sessions` for DSH and `~/.local/share/opencode` (directory containing `opencode.db` and optionally `opencode-local.db`) for OpenCode. `--out` is required and is overwritten on rerun (parent directories are created).
- Session files, databases, and adapter state are never modified. OpenCode databases are opened strictly read-only and queried only via index-backed queries (a covering-index `session_id` enumeration plus indexed per-session reads on `session_message` and `session_part`; frozen legacy `message`/`part` tables are skipped because their sessions are already contained in `session_message`). On a cold WAL database SQLite itself may create empty `-shm`/`-wal` lock files during a read open without touching database bytes. If the same session id exists in both `opencode.db` and `opencode-local.db`, `opencode.db` wins and the duplicate session is counted in `Duplicate sessions skipped`.
- Output lines contain token counts, model `provider/model`, timestamps, host `costUsd` (where reported — OpenCode reports cost including `0` on subscription routes, DSH is `null`), and one-way SHA-256 hashes — no conversation text and no filesystem paths. `null` cache counts mean the provider did not report them, distinct from a reported `0`. `source: "history"` means reconstructed context: local token estimates exclude tool schemas, and on OpenCode `toolsChanged` is `null` after the first step because tool schemas are not stored on message rows.
- Exit code is `0` on completion with a count summary (`Files read`, `Files skipped`, `Steps harvested`, `Steps skipped`, `Corrupt lines`, `Duplicate sessions skipped`, plus per-file skip reasons for up to 20 skipped files); `2` for invalid flags or unsupported `--harness`; `1` for `--root` type or I/O errors.

### Privacy

Private by default: machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble, recall and search results, cross-session excerpts, compaction checkpoints — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. Redaction is on by default and configurable per project (`redact: {enabled, preset, allows[]}`); per-harness surfaces are documented in each adapter README. See [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md#secrets-never-leave-the-machine).

### Documentation

- [Overview and setup](https://github.com/jwitmann/vcc-brain#readme)
- [Getting Started](https://github.com/jwitmann/vcc-brain/blob/main/docs/getting-started.md)
- [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md)
- [Troubleshooting](https://github.com/jwitmann/vcc-brain/blob/main/docs/troubleshooting.md)

Licensed under the BSD 3-Clause License.
