# VCC Brain for Codex

VCC Brain gives Codex durable project and user context maintained by agents as readable Markdown.

## Install

```sh
vcc-brain-helper install codex
```

Start a fresh Codex session after installation. Codex reviews plugin hooks on startup; approve the VCC Brain hooks when prompted. Until the hooks are trusted, Codex skips preamble injection.

The plugin injects the VCC Brain preamble into new and cleared sessions, reinjects it after context compaction, and injects it into delegated subagents. Resumed and forked sessions keep their existing context.

The three VCC Brain workflows are available as explicitly invoked skills: `$vcc-brain-user-init`, `$vcc-brain-project-init`, and `$vcc-brain-index`. Codex plugins do not register slash commands; invoke the skills by name.

### Privacy

Private by default: machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble, recall and search results, cross-session excerpts — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. There is no Codex-side setting: the only surface is the `redact` block in your project's `.vcc-brain/config.json`, which `preamble` reads on every render. Add exact values to `allows` when a fixture key must stay readable. See [Architecture](https://github.com/jwitmann/vcc-brain/blob/main/docs/architecture.md#secrets-never-leave-the-machine).

Updates are applied by rerunning `vcc-brain-helper install codex`. Hook definitions stay byte-stable across releases, so updates normally do not require renewed trust.
