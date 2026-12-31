# OpenCode

OpenCode V2 is the supported version. OpenCode V1 is not supported.

### Install

Requires Node.js 20 or newer (for VCC Brain Helper) and the [Helper](../../README.md#installation) installed.

```sh
vcc-brain-helper install opencode
```

Add `--with-vcc` to also install the deterministic compaction engine (`opencode-vcc-compaction`).

Restart OpenCode after installation. Until OpenCode reloads the plugin, commands and preamble injection will not work.

OpenCode V1 is not supported and its package was never published, so there is no working V1 install route. Installing V2 does not remove or migrate existing plugin registrations.

### Verify

In a new conversation, ask:

```text
Is VCC Brain guidance available to you? Give a brief outline of what it says.
```

The agent should confirm the guidance is loaded and outline the brain, partitions, and memory-aware workflow. If it cannot, injection is not working.

Secondary signals: the home footer shows `VCC Brain Ready (vX.Y.Z)` and the session sidebar shows partition states. `VCC Brain Connecting` means the TUI is still verifying the server plugin; `VCC Brain Unavailable` means the status query failed. Status refreshes automatically after the TUI reconnects to a restarted server or an active top-level session becomes idle.

### Commands

- `/vcc-brain:user-init`
- `/vcc-brain:project-init`
- `/vcc-brain:index`

Run each in a new conversation. See [Getting Started](../getting-started.md#appendix-commands) for what each command does.

Once the basics are running, see [Context Management](#context-management): deterministic trim and compaction that reduce what a session resends to the model. Off by default — when enabled alongside `opencode-vcc-compaction`, it stands compaction and anchor shaping down automatically while keeping TRIM on (see [One compaction provider per session](#one-compaction-provider-per-session)).

### Context Management

When enabled, VCC Brain reduces what a session resends to the model. Three deterministic rules, evaluated with token arithmetic and host-reported run outcomes — never model judgment. TRIM and omission recovery are ours. Backstop compaction shaping is prompt-only (`buildCompactionPrompt` instructions on the compaction system prompt), and the host's summarizer writes the summary. Deterministic no-model-call compaction and per-session checkpoint recall (`vcc_recall` / `vcc_search`) belong to the external [VCC engine](https://github.com/jwitmann/opencode-vcc-compaction) (`opencode-vcc-compaction`) when installed; Brain has no in-tree checkpoint compiler or snapshot store on OpenCode.

Why shaped compaction matters: a plain summarizer rewrites what it touches, including your rules — a restated rule is a different rule, and the next session treats the paraphrase as fact. VCC Brain's compaction instructions forbid restating Brain content: durable findings are written to the Brain before summarizing, the summary references Brain paths instead of inlining them, and trimmed tool output keeps verbatim omission handles recoverable through `vcc-brain-read_omitted`. Your rules survive long sessions as pointers to verbatim source. Shaping is prompt-only — the host still writes the summary.

1. A run ends successfully and context clears `compactFloorTokens`: call for a compaction once.
2. Estimated context passes `ratio` of the model window: trim bulky tool I/O, then call for a compaction if still over.
3. Estimated context passes `hardCapTokens`: same as above, absolute.

These rules issue compaction *calls* — requests to the host. Triggers decide *when*; in the OpenCode backstop the host's LLM summarizer decides *how*, shaped by our compaction instructions.

Trimming replaces completed tool outputs with short notices and stores the originals on disk; tool-call inputs are never trimmed. Compaction summarizes history through the host's normal compaction, shaped to reference your Brain instead of inlining it. In the backstop the compaction hook only shapes the summary instructions and records a receipt (`engine: "shaped"`); the host summarizer performs the compaction.

#### Prerequisites

The Brain must exist: run `/vcc-brain:user-init` (cross-project memory) or `/vcc-brain:project-init` (project memory) first. Without an initialized Brain the feature stays off and records one refusal receipt per session explaining why. The feature itself is off by default.

#### One compaction provider per session

When `opencode-vcc-compaction` (or another engine exposing its VCC recall tools) is installed, it owns compaction and per-session checkpoint recall (`vcc_recall` / `vcc_search`). The plugin detects it by declared plugin or package identity — `plugin.id` `opencode-vcc-compaction`, or package `source.target` `opencode-vcc-compaction` (optionally pinned `@version`) — or by the tool names `vcc-recall` / `vcc-search` / `vcc_recall` / `vcc_search`, never by directory paths or folder names. It checks at setup and once more on first session activity for engines that load after us.

Plugin entries with `state.status === "failed"` are ignored. With `contextManagement` enabled, detection makes Brain automatically yield compaction: its compaction hook and prompt shaping stop, `vcc-brain-anchor` is not registered (or is removed on deferred detection), and pressure `ratio`/`hard-cap` compaction requests are not forwarded, with a warning toast explaining what happened. Everything else keeps working alongside the engine:

- TRIM and omission recovery stay on: `vcc-brain-read_omitted` and `vcc-brain-prune` recover and prune Brain-trimmed tool payloads (`vcc-brain-read_omitted` is not a checkpoint recall tool).
- `compactOnComplete` stays on: end-of-run compaction requests still call `session.compact`, which runs as a host `manual` compaction shaped by VCC when VCC owns compaction. VCC shapes without self-triggering pressure compaction, so the host's `compaction.auto` setting remains relevant for pressure relief between `compactOnComplete` cuts rather than needing `compactOnComplete` disabled.
- Cross-session recall, preamble, refresh, and brain updates stay on (`vcc-brain-search-sessions` and `vcc-brain-recall-session` are unaffected).

What survives a VCC-compiled cut is controlled by the engine's own settings, not Brain's. `opencode-vcc-compaction` keeps its verbatim post-cut tail under its `keepTokens` budget (default 10,000 estimated tokens for the `keepID` cut; setting `keepTokens: 0` or an explicit `keepMessages` uses message-count cutting instead, default 6) and sizes the compiled checkpoint with `maxTokensRatio: 0.04` floored at `maxTokens` (default 8,192, so effective `maxTokens` is `max(maxTokens, floor(limit.context × 0.04))`; `maxTokensRatio: 0` opts out). Those knobs differ from OpenCode's host `compaction.keep.tokens` (which does not override plugin `keepID`), from Brain TRIM's `keepRecentTurns` (a count of trailing tool outputs protected from omission), and from Brain's `compactFloorTokens` pressure/task-complete threshold. They also apply to `compactOnComplete` cuts because those reach VCC as host manual cuts. Check the plugin's own README for current defaults and tuning; these defaults have not been independently A/B-tested for recall quality by Brain.

Brain never registers `vcc-brain-recall` or `vcc-brain-search` on OpenCode in any mode, and never writes `context-snapshot` files.

#### Configuration

Preferred: per-project `<project>/.vcc-brain/config.json`, using the same flat block names (no `vcc-brain` wrapper). `vcc-brain-helper project init` scaffolds it with everything disabled; the setup interview asks which features to enable. Present fields merge over plugin options below, so the project file wins on conflict:

```json
{
  "contextManagement": {
    "enabled": true,
    "ratio": 0.8,
    "hardCapTokens": 250000,
    "keepRecentTurns": 3,
    "compactOnComplete": true,
    "compactFloorTokens": 32000
  }
}
```

Alternative: organization-wide defaults through the `plugins` entry's `options` in global (`~/.config/opencode/opencode.json`) or project-root `opencode.json`/`opencode.jsonc` — which merge, so project settings add to global ones. Note: `.opencode/opencode.json` inside a project is not a live config path; plugin entries there are ignored. A local directory plugin entry resolves `<dir>/index.js` and ignores `package.json` `main`, so point it at the built `dist` directory:

```jsonc
{
  "plugins": [
    {
      "package": "<vcc-brain>/packages/opencode-v2/dist",
      "options": {
        "vcc-brain": {
          "contextManagement": {
            "enabled": false,
            "ratio": 0.8,
            "hardCapTokens": 250000,
            "keepRecentTurns": 3,
            "compactOnComplete": true,
            "compactFloorTokens": 32000,
            "omissionRetentionDays": 30,
            "omissionMaxBytes": 33554432,
            "omissionMaxPayloads": 2000
          }
        }
      }
    }
  ]
}
```

- `enabled`: the master switch. Vanilla VCC Brain behavior is unchanged while `false`.
- `ratio`: trim past this fraction of the model's declared window.
- `hardCapTokens`: trim past this absolute size. The backstop when the model window is unknown.
- `keepRecentTurns`: the most recent assistant turns are never trimmed.
- `compactOnComplete`: call for a host compaction at the end of successful runs — the call only; the active engine performs the summary.
- `compactFloorTokens`: skip end-of-run compaction below this size; small sessions gain nothing from it.
- `omissionRetentionDays`: positive number of days for maximum age of retained omitted payloads (default `30`). Set `null` to disable age-based eviction; `0` is invalid.
- `omissionMaxBytes`: positive integer maximum total live omitted payload bytes per session (default `33554432`, 32 MiB), oldest evicted first. Set `null` to disable; `0` is invalid.
- `omissionMaxPayloads`: positive integer maximum live omitted payload files kept per session (default `2000`) as an inode guard. Set `null` to disable; `0` is invalid.

#### What it leaves behind

Receipts, one JSON line per trim or compaction, at `~/.vcc-brain/state/context-log/<sessionID>.log`:

```text
trim trigger=hard-cap tokens=20206 removed=8305 omissions=1
compact trigger=task-complete summarized=11951
```

`trim` receipts record `tokens` as the pre-trim context estimate, and `removed` / `omissions` as the total tokens removed and replaced part count across all replacements applied on that request.

Compact receipts name their cause: the firing trigger, or `manual` for compactions you (or the host) initiated. On non-manual causes `summarized` records the pre-trim trigger estimate (the same value trigger dedup and restart hydration use); `manual` receipts record the compaction-time calibrated estimate. Backstop compaction receipts carry `engine: "shaped"`; under stand-down Brain writes no compaction receipts. Refusals look like `refusal reason=brain-unavailable`.

Trimmed payloads live as plain files under `~/.vcc-brain/state/omitted/<sessionID>/<contentID>`, with an append-only `index.jsonl` mapping `key` to `contentID` per session. Pruning deletes payload files only and never rewrites `index.jsonl`, so a key always keeps its `contentID` and re-trimming after pruning re-emits the byte-identical notice without rewriting files. Old `index.jsonl` rows stay as tiny tombstones so content IDs never recycle. Defaults are 30 days, 32 MiB, and 2,000 live payloads, plus cross-session cleanup of payloads in sessions inactive over `omissionRetentionDays` and a 512 MiB global payload byte ceiling. These are operational state, not Brain documents: never cataloged, safe to delete when the session is done with.

#### Recovering trimmed content

A notice in place of trimmed output names a content ID. In the same session, ask the agent to call `vcc-brain-read_omitted` with that ID — or call it yourself with the ID from the receipt log. IDs from other sessions do not resolve; re-trimming a session reuses the same IDs. When retention prunes a payload file, its notice keeps its ID and `vcc-brain-read_omitted` replies that the payload was pruned by retention limits and to re-read the file or re-run the command (distinct from the not-found reply for an ID never stored). `vcc-brain-prune` prunes on demand using your configured limits when called with no arguments; passing `maxAgeDays: 0` clears unprotected payloads immediately.

Brain does not provide per-session checkpoint recall tools (`vcc-brain-recall` / `vcc-brain-search` do not exist on OpenCode). For deterministic checkpoints and exact `(seq)` or transcript recall of compacted checkpoints, install `opencode-vcc-compaction` (its `vcc_recall` and `vcc_search` tools own checkpoint recall). In the OpenCode backstop, `vcc-brain-anchor` provides deterministic task orientation across compactions (staged via `action: "stage"`, consumed into the compaction prompt, and surfaced in the preamble task-anchor section on later turns).

#### Notes and limits

- An over-threshold pass that fires writes a trim receipt and records trigger dedup only when it replaces at least one part or actually forwards a compaction request; zero-effect passes write no receipt and consume no dedup. Steady-state re-trims apply silently with identical notices.
- Size estimates calibrate local token counts against the provider's latest step token total (ratio clamped between 0.5 and 4, scale 1 before the first anchored step), so trims that only change the outgoing request do not make the next estimate undercount full history.
- A satisfied trigger rests until context grows again (10 percent of the window or 25,000 tokens), so continued sessions do not re-compact on every run.
- Pending, running, and errored tool calls, user messages, and the preamble are never trimmed.
- Under `opencode run`, a compaction requested at the very end of the run can occasionally lose a race with process shutdown; mid-run compactions and interactive sessions are unaffected.

### Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk — independent from context management, disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "preambleRefresh": { "enabled": true } }`, scaffolded disabled by project init); the plugin-`options` form below sets organization-wide defaults instead:

```jsonc
{
  "plugins": [
    {
      "package": "<vcc-brain>/packages/opencode-v2/dist",
      "options": {
        "vcc-brain": {
          "preambleRefresh": {
            "enabled": true
          }
        }
      }
    }
  ]
}
```

A Brain change re-renders from current disk state only when the provider's prompt cache is cold — rewriting the request prefix on a hot cache burns tokens for nothing. A hot-cache change waits for the next cold request, and the first request after a compaction refreshes unconditionally (compaction already flushed the cache). A refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble and surface through the existing error channel.

### Brain Updates

Opt-in nudge to record durable knowledge — never an automatic Brain writer. Disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "brainUpdates": { "enabled": true, "toolCallThreshold": 25 } }`, scaffolded disabled by project init); the plugin-`options` form below sets organization-wide defaults instead:

```jsonc
{
  "plugins": [
    {
      "package": "<vcc-brain>/packages/opencode-v2/dist",
      "options": {
        "vcc-brain": {
          "brainUpdates": {
            "enabled": true,
            "toolCallThreshold": 25
          }
        }
      }
    }
  ]
}
```

The adapter counts distinct completed tool calls since the last Brain change and appends one static reminder on the first request crossing the threshold. The reminder names no content and requires no edit: when nothing durable emerged, the agent makes none. A Brain change resets the baseline without reminding, and later crossings stay quiet until the Brain moves again.

### Per-Agent Preamble Policy

Optional overrides controlling which agents receive the memory context and the brain-update maintenance reminder, plus agent-specific guidance. With no `agents` block, every agent receives today's preamble unchanged — existing configs work as-is.

```jsonc
{
  "agents": {
    "my-custom-agent": { "maintenance": false },
    "default": {
      "guidance": ["Follow the project's error-handling conventions."],
      "guidanceFiles": ["docs/team-notes.md"]
    }
  }
}
```

Entries match the OpenCode agent ID; `default` applies to every agent without its own entry, and is itself optional. `memoryContext: false` withholds the memory content — and its load-failure diagnostic too, since the agent had nothing to use. `maintenance: false` withholds the brain-update reminder. `guidance` is inline text (a string or array of strings); `guidanceFiles` are project-relative paths read at injection time. Combined guidance is capped at 8000 characters. Prefer `<project>/.vcc-brain/config.json` (flat block names); the plugin-`options` form under `vcc-brain` sets organization-wide defaults instead, and the project file wins on conflict. An invalid block warns once and falls back to defaults.

### Cross-Session Recall

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. Same-session recovery of Brain-trimmed tool payloads uses `vcc-brain-read_omitted`, and checkpoint recall belongs to `opencode-vcc-compaction` when installed; the cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the setup-time project directory plus mutual peers; out-of-scope sessions are excluded, not downranked. Indexing happens automatically in the background: search and recall only read the index and kick a single background refresh when it is more than 30 seconds stale and no index run is active. A cold or freshly updated index briefly reports that indexing is still in the background — nothing to run by hand. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed.

Declare peers in the project's `.vcc-brain/config.json`:

```jsonc
{ "peers": ["/home/jerome/checkouts/other-project"] }
```

Sharing is mutual: the other project must list this one back. Without a mutual declaration, recall stays scoped to the current project.

### Redaction

Memory and index renders, restored omission payloads, cross-session excerpts, and staged anchor text in compaction instructions mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. Configure with `"vcc-brain": { "redact": {…} }` in `opencode.json`, merged over by the top-level `redact` block in `<project>/.vcc-brain/config.json`. `allows` takes exact values that must never mask, such as example keys or test fixtures.

OpenCode's own file-reading tools are outside the contract: they only mask where VCC Brain renders.

### Update

OpenCode V2 owns plugin updates:

```sh
opencode plugin check
opencode plugin update
```

Restart OpenCode after updating.

### Troubleshooting

- `VCC Brain Connecting` persists: the server plugin is not active. Rerun `vcc-brain-helper install opencode` and restart OpenCode.
- `VCC Brain Unavailable` or sidebar `Error`: see [Troubleshooting](../troubleshooting.md). After restarting a remote server, the TUI retries status on reconnect; if it remains unavailable, check the server logs and rerun `vcc-brain-helper install opencode`.
- Duplicate plugin failures after installing both the global package and a local dev build: OpenCode V2 cannot dedupe package identity. Remove one source with `opencode plugin remove`.
