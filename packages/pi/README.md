# VCC Brain for Pi

VCC Brain gives Pi durable project and user context maintained by agents as readable Markdown.

## Install

```sh
vcc-brain-helper install pi
```

Add `--with-vcc` to also install the deterministic compaction engine (`pi-tuck`, maintained outside this project).

The extension injects one immutable rendered VCC Brain preamble into every model call for each session and registers `/vcc-brain:user-init`, `/vcc-brain:project-init`, and `/vcc-brain:index`.

Pi displays VCC Brain status in its footer. Pi checks installed packages for updates and prompts you to run `pi update --extensions` when an update is available.

### Privacy

Private by default: machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble and guidance, restored omission payloads, recall and search results, cross-session excerpts — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. Configure with top-level `"redact": {…}` in `<project>/.vcc-brain/config.json` (legacy `<project>/.operator/config.json` fallback; no `"vcc-brain"` wrapper and no settings-file layer; a broken block falls back to default-on masking). `allows` takes exact values that must never mask, such as example keys or test fixtures. See [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md#secrets-never-leave-the-machine).

## Context management

Opt-in via `"contextManagement": { "enabled": true }` in `<project>/.vcc-brain/config.json` (flat top-level block, off by default, reloaded per event without restarting Pi). Brain runs no local `vcc` checkpoint compiler override on Pi. Without `pi-tuck`, it trims tool outputs into lossless omission notices (`vcc-brain-read_omitted`), runs safe post-settle pressure and `compactOnComplete` triggers whose Brain-requested summaries carry Brain `customInstructions` (host-initiated compactions use Pi's native summarizer), and offers branch-history `vcc-brain-recall` / `vcc-brain-search` alongside cross-session `vcc-brain-search-sessions` / `vcc-brain-recall-session`. With [pi-tuck](https://github.com/galyavin/pi-tuck) installed (detected automatically from its runtime tools/commands/package source), `pi-tuck` owns compaction and checkpoint recall while TRIM (skipping `pi-tuck` clip outputs and tiny outputs) and `compactOnComplete` stay on, and `vcc-brain-recall` and `vcc-brain-search` are removed from the active tool loadout. See the [Pi harness guide](https://github.com/jwitmann/vcc-brain/blob/main/docs/harnesses/pi.md#compaction) for the full guide.
