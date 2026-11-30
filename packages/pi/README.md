# VCC Brain for Pi

VCC Brain gives Pi durable project and user context maintained by agents as readable Markdown.

## Install

```sh
vcc-brain-helper install pi
```

The extension injects one immutable rendered VCC Brain preamble into every model call for each session and registers `/vcc-brain:user-init`, `/vcc-brain:project-init`, and `/vcc-brain:index`.

Pi displays VCC Brain status in its footer. Pi checks installed packages for updates and prompts you to run `pi update --extensions` when an update is available.

## Context management

Opt-in via `"vcc-brain": { "contextManagement": { "enabled": true } }` in `~/.pi/agent/settings.json`. When enabled, the adapter trims tool outputs with omission recovery (`vcc-brain-read_omitted`), fires threshold-triggered compactions, and persists deterministic verbatim checkpoints (falling back to shaped host summaries). Per-session `vcc-brain-recall` / `vcc-brain-search` and cross-session `vcc-brain-search-sessions` / `vcc-brain-recall-session` tools recover compacted and past-session content. With [pi-tuck](https://github.com/galyavin/pi-tuck) installed, the adapter defers compaction to it automatically. `"mode": "vcc"` selects the same external-engine split for a VCC-family engine: trim, threshold requests (unshaped), and omission recovery stay on while the override and same-session recall tools stand down. See [docs/harnesses/pi.md](../../docs/harnesses/pi.md) for the full Pi guide.
