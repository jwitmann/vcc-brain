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

### Configuration

All configurable VCC Brain features on Pi read one per-project file: `<project>/.vcc-brain/config.json` in the session's project directory (`context.cwd`), with legacy `<project>/.operator/config.json` used only when the primary file is absent. Feature blocks are flat top-level keys with no `vcc-brain` wrapper: `contextManagement`, `preambleRefresh`, `brainUpdates`, `redact`, and `agents` (`peers` for cross-session recall shares the same file). Pi never reads VCC Brain config from `~/.pi/agent/settings.json`, `PI_CODING_AGENT_DIR`, or project `.pi/settings.json`, and ignores a `"vcc-brain"` key if present.

The file is scaffolded by `/vcc-brain:project-init` with context management, preamble refresh, and brain-update nudges disabled (identical to no file). Edits are picked up on the next event or tool call — no Pi restart is required.

An absent file or absent block uses defaults (all features off except `redact`, which defaults on). Unreadable files (other than absence), invalid JSON, a non-object JSON root, or wrong-typed values fail loud rather than running with half-parsed config:

- Context-management trim skips that pass and shows a `· VCC Brain Config Error` status plus an error notification when UI exists; idle compaction triggers and compaction receipts stand down for that event.
- Preamble refresh, brain-update reminders, and per-agent policy fall back to off/default policy for that event.
- Redaction falls back to the default-on masking policy (over-scrubs, never under-scrubs).

Fix `.vcc-brain/config.json` and the next event uses it immediately.

### Compaction

VCC Brain's Pi context management is opt-in via `contextManagement.enabled: true` in `<project>/.vcc-brain/config.json` (off by default; see [Configuration](#configuration)). Brain never compiles a local `vcc` checkpoint on Pi and never registers a `session_before_compact` override or cancellation handler: summaries are produced by Pi's native summarizer, or by `pi-tuck` when you pair it. There is no mode key — ownership follows automatic detection of `pi-tuck` and a stale `mode` key in config is ignored.

Without `pi-tuck` (standalone backstop), `contextManagement.enabled: true` provides:

- TRIM and omission recovery: bulky non-error tool outputs above the size floor (128 words or 1024 characters) outside the trailing keep window (`keepRecentTurns`, default 3) are stored with stable `omitted-NNN` IDs and replaced in outbound context by notices restored via `vcc-brain-read_omitted`; payloads are pruned automatically by retention sweeps (see [Omission Trim Retention](#omission-trim-retention)).
- Safe idle pressure and `compactOnComplete` triggers: triggers evaluate after `agent_settled` (never inside `turn_end`, `agent_end`, or `agent_before_settle`) and dispatch inside a guarded zero-delay timer that re-checks the agent is still idle, generation has not changed, Brain is available, context token usage is known (Pi reports unknown tokens right after a compaction until a new assistant reply), and no compaction already landed at or after the run's end. Pressure (`ratio` default 0.8, `hardCapTokens` default 250000) and `compactOnComplete` (default `true` over `compactFloorTokens` default 32000) both run, with pressure winning ties; failure cooldown backoff suppresses retry storms without stamping dedup markers.
- Summary shaping on Brain-requested cuts: Brain-requested compactions pass `customInstructions` (Brain paths plus the `vcc-brain-read_omitted` recovery rule) to Pi's native summarizer and record `engine: "shaped"` receipts. Host-initiated `/compact`, `threshold`, and `overflow` compactions use Pi's native summarizer without Brain instructions (`trigger: "manual"`, `engine: "unknown"`).
- Per-session recall and search active: `vcc-brain-recall` and `vcc-brain-search` search and restore current branch history. `(seq N)` positions are positions returned by `vcc-brain-search` over current branch history (branch navigation shifts them), and `type: "checkpoint"` `id` is the ordinal of a compaction summary on this branch (`"1"` = oldest). Cross-session `vcc-brain-search-sessions` / `vcc-brain-recall-session` also stay active.

With [pi-tuck](https://github.com/galyavin/pi-tuck) paired (installed via `pi install npm:pi-tuck` or `vcc-brain-helper install pi --with-vcc`), coexistence is automatic. The adapter detects `pi-tuck` from its runtime artifacts — its `tuck_recall` tool, declared package `source` (`npm:pi-tuck` on package-origin `sourceInfo`), or `tuck` / `tuck-incident` commands — using `pi-tuck.json` in the agent directory only as a supplementary fallback (never local folder paths). A leftover `pi-tuck.json` alone still counts as present (memoized for the process) until you delete it and start a fresh Pi process — delete it when uninstalling `pi-tuck` so Brain does not keep its backstop recall tools holstered without an active `pi-tuck`. While `pi-tuck` is present:

- `pi-tuck` owns compaction cuts, pressure, and checkpoint recall (`tuck_recall` uses its `entryId`/index/query locator model).
- TRIM stays on under threshold pressure (`contextManagement.enabled`), skipping outputs that already carry `pi-tuck` clip markers (`[pi-tuck:` or `tuck_recall {`) and tiny outputs below 128 words / 1024 characters, with `vcc-brain-read_omitted` recovering Brain-trimmed payloads.
- `compactOnComplete` stays on (when enabled and over `compactFloorTokens`): after `agent_settled` at idle it requests one cut without Brain custom instructions so `pi-tuck` builds its own summary (`engine: "unknown"` receipts). It yields to cuts `pi-tuck` or the host already ran at run end and skips if you disabled `compactOnComplete`.
- Pressure (`ratio`/`hardCapTokens`) requests from Brain stand down — `pi-tuck` owns pressure.
- `vcc-brain-recall` and `vcc-brain-search` are removed from the model's active tool loadout (`setActiveTools` filtering, so only one checkpoint pointer model is offered to the model); they remain registered in Pi's tool registry and re-appear if you run without `pi-tuck` in a fresh process. `vcc-brain-read_omitted`, cross-session recall, preamble, preamble refresh, and brain updates all stay active.

### Omission Trim Retention

When context management is enabled on Pi, trim persists size-eligible non-error tool-result payloads (above 128 words or 1024 characters, and carrying no `pi-tuck` clip marker) outside the trailing keep window as files under `<sessionDir>/vcc-brain/omitted/<sessionID>/` and replaces them in the outbound request with notices carrying `Content ID: omitted-NNN`. Keys are `pi:<toolCallId>:output` (independent of message position), and the mapping index is append-only: pruning deletes payload files only, never index rows, so re-trimming a key always emits the same notice and IDs never recycle.

Per-session retention defaults to 30 days, 32 MiB, and 2,000 live payload files. Configure optional overrides inside `contextManagement` in `<project>/.vcc-brain/config.json` (flat keys alongside `enabled`, `ratio`, etc.):

- `omissionRetentionDays`: positive number of days for maximum payload age (default `30`); set `null` to disable age-based eviction; `0` is invalid.
- `omissionMaxBytes`: positive integer maximum total live omitted payload bytes (default `33554432`, 32 MiB); set `null` to disable; `0` is invalid.
- `omissionMaxPayloads`: positive integer maximum live omitted payload count (default `2000`) as an inode guard; set `null` to disable; `0` is invalid.

Count sweeps run on stores that add payloads and full policy sweeps run at most once per session per 5 minutes on trim, with the current batch's fresh payloads protected from that run's sweeps. No cross-session sweep is needed on Pi because each session has its own store directory. Trim receipts record each pass that stores new payloads, and a pass whose receipt write fails leaves messages untouched and retries the receipt on a later pass before applying notices. Pruned payload handles stay valid as identifiers but report on `vcc-brain-read_omitted` that they were pruned by retention limits and tell you to re-read the source file or re-run the command; IDs never stored return a separate not-found message.

### Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk — independent from context management, disabled by default, with its own switch. Configure in the top-level `preambleRefresh` block in `<project>/.vcc-brain/config.json`:

```jsonc
{ "preambleRefresh": { "enabled": true } }
```

Evaluation runs per context event after trim and re-renders only when the Brain fingerprint changed. This host exposes no generation counter and no prompt-cache report, so the cold-cache gate always passes; the size floor still applies: no refresh below the floor unless a compaction just ran (a compaction arms a one-shot bypass when `contextManagement` and Brain are enabled). A refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble. Wrong-typed blocks fail loud per [Configuration](#configuration) and leave refresh off until fixed.

### Brain Updates

Opt-in nudge to record durable knowledge — never an automatic Brain writer. Disabled by default, with its own switch. Configure in the top-level `brainUpdates` block in `<project>/.vcc-brain/config.json`:

```jsonc
{ "brainUpdates": { "enabled": true, "toolCallThreshold": 25 } }
```

The adapter counts completed tool calls since the last Brain change — assistant tool calls paired with results by ID (errors count); the adapter's own `vcc-brain-*` tool calls are excluded — and appends one static reminder on the first request crossing the threshold. The reminder is one-shot and is never baked into the cached preamble. A Brain change resets the baseline, and the per-agent `maintenance` switch gates the reminder per agent (see [Per-Agent Preamble Policy](#per-agent-preamble-policy)). Every reminder appends one JSON line to the session context log. Wrong-typed blocks fail loud per [Configuration](#configuration) and leave reminders off until fixed.

### Per-Agent Preamble Policy

Optional overrides controlling which agents receive the memory context and the brain-update maintenance reminder, plus agent-specific guidance. With no `agents` block, every agent receives today's preamble unchanged — existing configs work as-is.

```jsonc
{
  "agents": {
    "subagent": { "maintenance": false },
    "default": {
      "guidance": ["Follow the project's error-handling conventions."],
      "guidanceFiles": ["docs/team-notes.md"]
    }
  }
}
```

Entries match the session class: `main` for interactive sessions, `subagent` for headless (`--no-session`) processes and forks or clones carrying a parent session; `default` applies to every agent without its own entry, and is itself optional. `memoryContext: false` withholds the memory content — and its load-failure diagnostic too, since the agent had nothing to use. `maintenance: false` withholds the brain-update reminder. `guidance` is inline text (a string or array of strings); `guidanceFiles` are project-relative paths read at injection time. Combined guidance is capped at 8000 characters. Configure in the top-level `agents` block in `<project>/.vcc-brain/config.json`. An invalid block fails loud per [Configuration](#configuration) and uses the default policy for that event until fixed.

### Cross-Session Recall

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. In backstop (without `pi-tuck`), use `vcc-brain-search` for the current conversation's branch history; with `pi-tuck` installed, per-session history recall belongs to `pi-tuck`'s `tuck_recall`. The cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the calling session's project plus mutual peers; out-of-scope sessions are excluded, not downranked. The machine-wide index builds and refreshes automatically in the background when search or recall runs and finds the index more than 30 seconds stale with no index run already active — nothing to run by hand. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed. On Pi the tools shell out to the Helper instead of reading the store in-process (`VCC_BRAIN_HELPER_BIN` overrides the binary).

Declare peers in the project's `.vcc-brain/config.json`:

```jsonc
{ "peers": ["/home/jerome/checkouts/other-project"] }
```

Sharing is mutual: the other project must list this one back. Without a mutual declaration, recall stays scoped to the current project.

### Redaction

Preamble and guidance, restored omission payloads, same-session recall and search results, and cross-session excerpts mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. Brain never compiles local checkpoint bodies on Pi: compaction summaries come from Pi's native summarizer or from `pi-tuck`, which handle their own summary text. Configure with top-level `"redact": {…}` in `<project>/.vcc-brain/config.json` (per project; a broken block falls back to default-on masking). `allows` takes exact values that must never mask, such as example keys or test fixtures.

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
- `· VCC Brain Config Error` or features not turning on: check `<project>/.vcc-brain/config.json` in the session's project directory — valid JSON, flat blocks (`contextManagement`, `preambleRefresh`, `brainUpdates`) with no `"vcc-brain"` wrapper, and correct value types. Settings in `~/.pi/agent/settings.json` are never read. Save the fixed file and send the next message; no restart needed.
