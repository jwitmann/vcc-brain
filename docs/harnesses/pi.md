# Pi

### Install

Requires Node.js 20 or newer (for VCC Brain Helper) and the [Helper](../../README.md#installation) installed.

```sh
vcc-brain-helper install pi
```

Start a new Pi session after installation.

### Verify

In a new conversation, ask:

```text
Is VCC Brain guidance available to you? Give a brief outline of what it says.
```

The agent should confirm the guidance is loaded and outline the brain, partitions, and memory-aware workflow. If it cannot, injection is not working.

Secondary signal: the footer shows `· VCC Brain Active (vX.Y.Z)`; local builds show `(Local Build)`. `· VCC Brain Unavailable` means memory failed to load. `· VCC Brain Error` means rendering failed — rerun the install command and restart Pi.

### Commands

- `/vcc-brain:user-init`
- `/vcc-brain:project-init`
- `/vcc-brain:index`

Run each in a new conversation. See [Getting Started](../getting-started.md#appendix-commands) for what each command does.

### Update

Pi reports available package updates at startup. Apply them with:

```sh
pi update --extensions
```

### Compaction

VCC Brain on Pi ships deterministic verbatim compaction: when context pressure trips a threshold (or on `/compact` and overflow recovery), the adapter compiles the discarded range with the VCC region compiler and persists the checkpoint with no model call, exactly like the OpenCode adapter. Shaped model summaries remain the fallback whenever the checkpoint would not shrink the request. This is opt-in context management (`"vcc-brain": { "contextManagement": { "enabled": true } }` in `~/.pi/agent/settings.json`); disabled, the adapter stays fully silent.

Coexistence with the third-party [pi-tuck](https://github.com/galyavin/pi-tuck) extension (deterministic cuts plus `tuck_recall`) is automatic: when pi-tuck is installed, VCC Brain holsters its own override and defers to it, logging receipts only. Standalone, VCC Brain compacts on its own. Either way the per-session `vcc-brain-recall` / `vcc-brain-search` tools recover pre-cut content, and `vcc-brain-search-sessions` / `vcc-brain-recall-session` search across sessions.

The legacy `"mode": "vcc"` value (`"vcc-brain": { "contextManagement": { "enabled": true, "mode": "vcc" } }`) is accepted by the config parser but behaviorally ignored (harmless): pi-tuck detection above is the only ownership signal, so the override stays armed and `vcc-brain-recall` / `vcc-brain-search` stay registered regardless of the value. Existing configs keep parsing; nothing needs to change.

### Troubleshooting

- No VCC Brain footer: the extension did not load. Rerun `vcc-brain-helper install pi` and start a new session.
- VCC Brain commands appear with a numeric suffix such as `:1`: another extension registered the same name. Use the suffixed name or rename the conflicting extension.
- Subagents do not receive VCC Brain: only persistent package registrations are inherited by child processes. Install via the command above rather than a temporary `-e` registration.
- Footer `Unavailable` or missing memory: see [Troubleshooting](../troubleshooting.md).
