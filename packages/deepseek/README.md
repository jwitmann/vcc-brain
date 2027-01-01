# VCC Brain for DeepSeek Harness

VCC Brain gives DeepSeek Harness durable project and user context maintained by agents as readable Markdown.

### Install

Requires Node.js `^24.22.3` or `>=26.13.1`, DeepSeek Harness `>=0.3.0-rc.2 <0.5.0-0`, and the [Helper](https://github.com/jwitmann/vcc-brain#installation) installed.

```sh
vcc-brain-helper install deepseek
```

Add `--with-vcc` to also install the deterministic compaction engine (`dsh-compaction-vcc`, maintained outside this project) into the same profiles.

Helper attempts the default Web and Desktop profiles independently. Restart Web after installation. Desktop uses its own bundled runtime: launch Desktop once to initialize its profile, fully quit the application, then rerun the install command using Desktop's installed `dsh` command.

Install into another profile with `vcc-brain-helper install deepseek --profile <profile-name>` or DeepSeek's native command:

```sh
dsh plugin --profile <profile-name> add @jwitmann/vcc-brain-deepseek
```

### Verify

Web and Desktop display `VCC Brain Ready (vX.Y.Z)` beneath the active conversation's composer when the plugin is available. In a new conversation, ask the agent whether VCC Brain guidance is available; it should outline the Brain, partitions, and memory-aware workflow.

### Commands

DeepSeek command names use hyphens:

- `/vcc-brain-user-init`
- `/vcc-brain-project-init`
- `/vcc-brain-index`

Profiles without DeepSeek's interactive command service still receive the VCC Brain preamble but do not expose these commands.

### Context Management

Opt-in via `"contextManagement": { "enabled": true }` in `<project>/.vcc-brain/config.json` (flat top-level block, `enabled` defaults `false`, live-reloaded on file change without a profile restart; requires an initialized Brain). Compaction always runs on the host backend that owns `ctx.compaction` — `dsh-compaction-vcc` when installed, otherwise DeepSeek's host summarizer with Brain's compaction guidance attached. Without a VCC backend, Brain evaluates backstop `ratio`/`hardCapTokens` pressure and `task-complete` triggers; with `dsh-compaction-vcc`, Brain stands down `ratio`/`hardCapTokens` pressure stashing and keeps `compactOnComplete` task-complete cuts (run via the session preset's own compaction engine — never borrowing the root engine for presets without one — and gated by `compactFloorTokens` plus a minimum compactable-span estimate `compactMinSpanTokens` outside `compactTailReserveTokens`). Under `dsh-compaction-vcc` >= 2.3.0 automatic preset takeover, preset instances take `thresholdRatio` from `compaction-vcc-preset-takeover`'s `config.engineConfig` (merged over built-in defaults, e.g. `config: { engineConfig: { thresholdRatio: 0.4 } }`), whereas the host `compaction-vcc` row's `config` only tunes the host-plane fallback engine. Optional `contextManagement.pruneToolResults` (default `false`) runs host `toolResultPruner` pruning below compaction thresholds in both modes — keep `pruneThresholdRatio` below the preset's effective `thresholdRatio` when pruning is enabled, and note host `pruneSession` prunes every surface tool result over `thresholdChars` (default 8,192 code points) with no recent-turn filter, while recovery reads the append-only session log via `vcc-brain-search` and `vcc-brain-recall` (no omission store or `vcc-brain-read_omitted` on DSH). See the [Context Management guide](https://github.com/jwitmann/vcc-brain/blob/main/docs/harnesses/deepseek.md#context-management) for all keys, coexistence details, and troubleshooting.

### Privacy

Private by default: machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble, recall and search results, cross-session excerpts, compaction checkpoints — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. Configure with `redact` in the DeepSeek profile, merged over by the top-level `redact` block in `<project>/.vcc-brain/config.json`. The standalone tool bundle reads only the project block, per call. `allows` takes exact values that must never mask, such as example keys or test fixtures. See [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md#secrets-never-leave-the-machine).

### Update

Rerun `vcc-brain-helper install deepseek`, or update a specific profile through DeepSeek:

```sh
dsh plugin --profile <profile-name> update @jwitmann/vcc-brain-deepseek
```

Fully quit Desktop before updating its profile and restart the affected profile after updating. See the [DeepSeek Harness guide](https://github.com/jwitmann/vcc-brain/blob/main/docs/harnesses/deepseek.md) for troubleshooting.
