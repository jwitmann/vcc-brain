# Pi

### Install

Requires Node.js 20 or newer (for VCC Brain Helper) and the [Helper](../../README.md#installation) installed.

```sh
vcc-brain-helper install pi
```

Add `--with-vcc` to also install the deterministic compaction engine (`pi-tuck`).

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

### Compaction

VCC Brain on Pi ships deterministic verbatim compaction: when context pressure trips a threshold (or on `/compact` and overflow recovery), the adapter compiles the discarded range with the VCC region compiler and persists the checkpoint with no model call, exactly like the OpenCode adapter. Shaped model summaries remain the fallback whenever the checkpoint would not shrink the request. This is opt-in context management (`"vcc-brain": { "contextManagement": { "enabled": true } }` in `~/.pi/agent/settings.json`); disabled, the adapter stays fully silent.

Coexistence with the third-party [pi-tuck](https://github.com/galyavin/pi-tuck) extension (deterministic cuts plus `tuck_recall`) is automatic: when pi-tuck is installed, VCC Brain holsters its own override and defers to it, logging receipts only. Standalone, VCC Brain compacts on its own. Either way the per-session `vcc-brain-recall` / `vcc-brain-search` tools recover pre-cut content, and `vcc-brain-search-sessions` / `vcc-brain-recall-session` search across sessions. There is no mode key: pi-tuck detection above is the only ownership signal, and a stale `mode` key in a config is ignored.

### Omission Trim Retention

When context management is enabled on Pi, trim persists eligible non-error tool-result payloads outside the keep window as files under `<sessionDir>/vcc-brain/omitted/<sessionID>/` and replaces them in the outbound request with notices carrying `Content ID: omitted-NNN`. Keys are `pi:<toolCallId>:output` (independent of message position), and the mapping index is append-only: pruning deletes payload files only, never index rows, so re-trimming a key always emits the same notice and IDs never recycle.

Per-session retention defaults to 30 days, 32 MiB, and 2,000 live payload files. Configure optional overrides inside `vcc-brain.contextManagement` in `~/.pi/agent/settings.json` (flat keys alongside `enabled`, `ratio`, etc.):

- `omissionRetentionDays`: positive number of days for maximum payload age (default `30`); set `null` to disable age-based eviction; `0` is invalid.
- `omissionMaxBytes`: positive integer maximum total live omitted payload bytes (default `33554432`, 32 MiB); set `null` to disable; `0` is invalid.
- `omissionMaxPayloads`: positive integer maximum live omitted payload count (default `2000`) as an inode guard; set `null` to disable; `0` is invalid.

Count sweeps run on stores that add payloads and full policy sweeps run at most once per session per 5 minutes on trim, with the current batch's fresh payloads protected from that run's sweeps. No cross-session sweep is needed on Pi because each session has its own store directory. Trim receipts record each pass that stores new payloads, and a pass whose receipt write fails leaves messages untouched and retries the receipt on a later pass before applying notices. Pruned payload handles stay valid as identifiers but report on `vcc-brain-read_omitted` that they were pruned by retention limits and tell you to re-read the source file or re-run the command; IDs never stored return a separate not-found message.

### Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk — independent from context management, disabled by default, with its own switch. Configure in the `vcc-brain` object in `~/.pi/agent/settings.json`:

```jsonc
{ "vcc-brain": { "preambleRefresh": { "enabled": true } } }
```

Evaluation runs per context event after trim and re-renders only when the Brain fingerprint changed. This host exposes no generation counter and no prompt-cache report, so the cold-cache gate always passes; the size floor still applies: no refresh below the floor unless a compaction just ran (compaction arms a one-shot bypass). A refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble. A wrong-typed block throws at startup instead of falling back.

### Brain Updates

Opt-in nudge to record durable knowledge — never an automatic Brain writer. Disabled by default, with its own switch. Configure in the `vcc-brain` object in `~/.pi/agent/settings.json`:

```jsonc
{ "vcc-brain": { "brainUpdates": { "enabled": true, "toolCallThreshold": 25 } } }
```

The adapter counts completed tool calls since the last Brain change — assistant tool calls paired with results by ID (errors count); the adapter's own `vcc-brain-*` tool calls are excluded — and appends one static reminder on the first request crossing the threshold. The reminder is one-shot and is never baked into the cached preamble. A Brain change resets the baseline, and the per-agent `maintenance` switch gates the reminder per agent (see [Per-Agent Preamble Policy](#per-agent-preamble-policy)). Every reminder appends one JSON line to the session context log. A wrong-typed block throws at startup instead of falling back.

### Per-Agent Preamble Policy

Optional overrides controlling which agents receive the memory context and the brain-update maintenance reminder, plus agent-specific guidance. With no `agents` block, every agent receives today's preamble unchanged — existing configs work as-is.

```jsonc
{
  "vcc-brain": {
    "agents": {
      "subagent": { "maintenance": false },
      "default": {
        "guidance": ["Follow the project's error-handling conventions."],
        "guidanceFiles": ["docs/team-notes.md"]
      }
    }
  }
}
```

Entries match the session class: `main` for interactive sessions, `subagent` for headless (`--no-session`) processes and forks or clones carrying a parent session; `default` applies to every agent without its own entry, and is itself optional. `memoryContext: false` withholds the memory content — and its load-failure diagnostic too, since the agent had nothing to use. `maintenance: false` withholds the brain-update reminder. `guidance` is inline text (a string or array of strings); `guidanceFiles` are project-relative paths read at injection time. Combined guidance is capped at 8000 characters. Configure in the `vcc-brain` object in `~/.pi/agent/settings.json`. An invalid block throws at startup, so fix the reported key rather than working around it.

### Cross-Session Recall

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. Use `vcc-brain-search` for the current conversation; the cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the calling session's project plus mutual peers; out-of-scope sessions are excluded, not downranked. Ask the agent to run `vcc-brain-helper recall-cross index` once to warm the machine-wide index. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed. On Pi the tools shell out to the Helper instead of reading the store in-process (`VCC_BRAIN_HELPER_BIN` overrides the binary).

Declare peers in the project's `.vcc-brain/config.json`:

```jsonc
{ "peers": ["/home/jerome/checkouts/other-project"] }
```

Sharing is mutual: the other project must list this one back. Without a mutual declaration, recall stays scoped to the current project.

### Redaction

Memory, recall, search, cross-session excerpts, and compaction checkpoint bodies mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. Configure with `"vcc-brain": { "redact": {…} }` in Pi's settings file; Pi has no project-level redaction surface. `allows` takes exact values that must never mask, such as example keys or test fixtures.

Pi's own file-reading tools are outside the contract: they only mask where VCC Brain renders.

### Update

Pi reports available package updates at startup. Apply them with:

```sh
pi update --extensions
```

### Troubleshooting

- No VCC Brain footer: the extension did not load. Rerun `vcc-brain-helper install pi` and start a new session.
- VCC Brain commands appear with a numeric suffix such as `:1`: another extension registered the same name. Use the suffixed name or rename the conflicting extension.
- Subagents do not receive VCC Brain: only persistent package registrations are inherited by child processes. Install via the command above rather than a temporary `-e` registration.
- Footer `Unavailable` or missing memory: see [Troubleshooting](../troubleshooting.md).
