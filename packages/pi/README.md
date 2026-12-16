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

Private by default: machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble, recall and search results, cross-session excerpts, compaction checkpoints — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. Configure with `"vcc-brain": { "redact": {…} }` in Pi's settings file; Pi has no project-level redaction surface. `allows` takes exact values that must never mask, such as example keys or test fixtures. See [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md#secrets-never-leave-the-machine).

## Context management

Opt-in via `"vcc-brain": { "contextManagement": { "enabled": true } }` in `~/.pi/agent/settings.json`. When enabled, the adapter trims tool outputs with omission recovery (`vcc-brain-read_omitted`), fires threshold-triggered compactions, and persists deterministic verbatim checkpoints (falling back to shaped host summaries). Per-session `vcc-brain-recall` / `vcc-brain-search` and cross-session `vcc-brain-search-sessions` / `vcc-brain-recall-session` tools recover compacted and past-session content. With [pi-tuck](https://github.com/galyavin/pi-tuck) installed, the adapter defers compaction to it automatically. See [docs/harnesses/pi.md](../../docs/harnesses/pi.md) for the full Pi guide.
