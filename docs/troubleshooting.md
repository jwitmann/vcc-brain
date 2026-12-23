# Troubleshooting

### Helper And Plugin Installation

#### Requirements

VCC Brain Helper requires Node.js 20 or newer.

#### Install Or Reinstall The Adapter

Run `vcc-brain-helper install <id>` for your harness — see the [harness docs](harnesses/) for the exact command, verification, and update behavior:

- [Claude Code](harnesses/claude-code.md)
- [Codex](harnesses/codex.md)
- [OpenCode](harnesses/opencode-v2.md)
- [Pi](harnesses/pi.md)
- [DeepSeek Harness](harnesses/deepseek.md)

Restart the harness after installation or repair. Until the harness reloads the adapter, setup commands and preamble injection will not behave as expected.

#### Helper Updates

Run `vcc-brain-helper version` to check for updates and `vcc-brain-helper upgrade` to install them. Setup and automatic loading recovery check the version before continuing. If Helper cannot determine whether Bun or npm owns the global installation, update it using the original installation method.

Adapter updates are harness-specific; see the [harness docs](harnesses/).

### Partition And Memory Repair

If a partition fails to load, the preamble directs the agent to repair loading before ordinary work. After successful recovery, start a new session and resubmit your original request so the complete preamble loads.

For on-demand diagnosis, ask the agent or run `vcc-brain-helper memory check` from the project directory. It validates loading only and does not modify files.

A stale Project Index surfaces as a warning, not an error: ask the agent to refresh the index through the `/vcc-brain:index` flow, which re-stamps it. `vcc-brain-helper index lint` checks for structural drift without modifying files.

#### Private Files Appear In Git

Run `vcc-brain-helper project status` to inspect ignore and tracking status. Project initialization ensures the exact `.vcc-brain/` entry is in the global Git ignore, but does not untrack files already committed or staged.

#### A Value I Need Keeps Coming Back Masked

That is redaction working: the value matches a secret detector (key, token, connection URI, `KEY=` assignment). If it is a placeholder that must never mask — an `EXAMPLE` key, a test fixture — add the exact value to the `allows` list in your project's `.vcc-brain/config.json`:

```json
{
  "redact": {
    "allows": ["sk-test-fixture-123"]
  }
}
```

Entries compare exactly, never as patterns, and reordering them changes nothing. If the value is a real secret, read it from the file yourself: raw content lives on your disk behind permission-locked stores, and Helper CLI output prints local text for commands no adapter injects. Our tools never return secret values by design. To switch redaction off entirely, set `"redact": {"enabled": false}` — tool outputs then return verbatim, and secrets can enter model turns again.

### Context Management Is Inert

Context management, preamble refresh, and brain-update nudges require an initialized Brain (`/vcc-brain:user-init` or `/vcc-brain:project-init`) and stay off without one — by design, never silently degraded. When a trigger fires while Brainless, the adapter records a refusal receipt instead of acting. Check the session context log (`~/.vcc-brain/state/context-log/<sessionID>.log` on OpenCode and DeepSeek; `<sessionDir>/vcc-brain/receipts/<sessionID>.log` on Pi): a JSON line with `"kind": "refusal"` and `"reason": "brain-unavailable"` means the Brain gate, not a bug. Trim and compaction receipts in the same file show what fired, what was removed, and which engine ran. On the DeepSeek Harness there is no Brain request-view trim by design (the host owns `llm/stream` requests, so Brain `trim` receipts never appear there), but `compact` and audit receipts (`refresh`, `brain-reminder`, `refusal`) do appear, and with opt-in `pruneToolResults` enabled `prune` tool-result pruning receipts also appear (recovery via `vcc-brain-search`/`vcc-brain-recall` — see [DeepSeek Harness](harnesses/deepseek.md#context-management)).

#### Old OpenCode Snapshot Or Checkpoint Recall Files

OpenCode no longer writes or reads per-session `context-snapshot` files and never registers `vcc-brain-recall` or `vcc-brain-search`. If `~/.vcc-brain/state/context-snapshot/` exists from an older version, it is never read and can be deleted safely. Older `[vcc-compaction ...]` checkpoints already present in session histories remain readable as plain summary text, but `(seq N)` checkpoint recall on OpenCode now comes from `opencode-vcc-compaction` (`vcc_recall` and `vcc_search` tools). Brain's `vcc-brain-read_omitted` continues to restore Brain-trimmed tool outputs, and `vcc-brain-search-sessions` / `vcc-brain-recall-session` restore past sessions.
