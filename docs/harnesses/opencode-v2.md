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

Secondary signals: the home footer shows `VCC Brain Ready (vX.Y.Z)` and the session sidebar shows partition states. `VCC Brain Connecting` means the TUI is still verifying the server plugin; `VCC Brain Unavailable` means the status query failed.

### Commands

- `/vcc-brain:user-init`
- `/vcc-brain:project-init`
- `/vcc-brain:index`

Run each in a new conversation. See [Getting Started](../getting-started.md#appendix-commands) for what each command does.

Once the basics are running, see [Context Management](#context-management): deterministic trim and compaction that reduce what a session resends to the model. Off by default — leave it off where a foreign compaction engine runs in the same sessions (see [One compaction provider per session](#one-compaction-provider-per-session)).

### Context Management

When enabled, VCC Brain reduces what a session resends to the model. Three deterministic rules, evaluated with token arithmetic and host-reported run outcomes — never model judgment. Trim is ours; snapshot recall is also ours, and the compaction override runs through an in-tree port of the [VCC reference engine](https://github.com/jwitmann/opencode-vcc-compaction) — a fallback subset (no `vccRev`/`vccConfigHash` stamping, no tunables), not the full engine.

Why shaped compaction matters: a plain summarizer rewrites what it touches, including your rules — a restated rule is a different rule, and the next session treats the paraphrase as fact. VCC Brain's compaction instructions forbid restating Brain content: durable findings are written to the Brain before summarizing, the summary references Brain paths instead of inlining them, and trimmed tool output keeps verbatim omission handles recoverable through `vcc-brain-read_omitted`. Your rules survive long sessions as pointers to verbatim source. Shaping is prompt-only — the host still writes the summary.

1. A run ends successfully and context clears `compactFloorTokens`: call for a compaction once.
2. Estimated context passes `ratio` of the model window: trim bulky tool I/O, then call for a compaction if still over.
3. Estimated context passes `hardCapTokens`: same as above, absolute.

These rules issue compaction *calls* — requests to the host. Our deterministic override produces the summary. Triggers decide *when*; the override decides *how*.

Trimming replaces completed tool outputs with short notices and stores the originals on disk; tool-call inputs are never trimmed. compaction summarizes history through the host's normal compaction, shaped to reference your Brain instead of inlining it. The host's own native compaction keeps working unchanged — this feature acts earlier and audits everything it does.

#### Prerequisites

The Brain must exist: run `/vcc-brain:user-init` (cross-project memory) or `/vcc-brain:project-init` (project memory) first. Without an initialized Brain the feature stays off and records one refusal receipt per session explaining why. The feature itself is off by default.

#### One compaction provider per session

Do not enable VCC Brain context management in a session that already runs another compaction/recall engine (for example the standalone `opencode-vcc-port`). Two active stacks write two snapshot stores and register two recall tool pairs with incompatible checkpoint shapes, and the agent can call the wrong recall. When our plugin detects a foreign engine it stands its own context management down automatically (warning toast; preamble, refresh, and brain updates stay on). Disable ours where a foreign engine owns the seam: exactly one provider summarizes and recalls per session.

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

Compact receipts name their cause: the firing trigger, or `manual` for compactions you (or the host) initiated. On non-manual causes `summarized` records the pre-trim trigger estimate (the same value trigger dedup and restart hydration use); `manual` receipts record the compaction-time calibrated estimate. Refusals look like `refusal reason=brain-unavailable`.

Trimmed payloads live as plain files under `~/.vcc-brain/state/omitted/<sessionID>/<contentID>`, with an append-only `index.jsonl` mapping `key` to `contentID` per session. Pruning deletes payload files only and never rewrites `index.jsonl`, so a key always keeps its `contentID` and re-trimming after pruning re-emits the byte-identical notice without rewriting files. Old `index.jsonl` rows stay as tiny tombstones so content IDs never recycle. Defaults are 30 days, 32 MiB, and 2,000 live payloads, plus cross-session cleanup of payloads in sessions inactive over `omissionRetentionDays` and a 512 MiB global payload byte ceiling. These are operational state, not Brain documents: never cataloged, safe to delete when the session is done with.

#### Recovering trimmed content

A notice in place of trimmed output names a content ID. In the same session, ask the agent to call `vcc-brain-read_omitted` with that ID — or call it yourself with the ID from the receipt log. IDs from other sessions do not resolve; re-trimming a session reuses the same IDs. When retention prunes a payload file, its notice keeps its ID and `vcc-brain-read_omitted` replies that the payload was pruned by retention limits and to re-read the file or re-run the command (distinct from the not-found reply for an ID never stored). `vcc-brain-prune` prunes on demand using your configured limits when called with no arguments; passing `maxAgeDays: 0` clears unprotected payloads immediately.

Checkpoints are a separate mechanism with their own recovery tools (`vcc-brain-recall`, `vcc-brain-search`); see the implementation spec for the contract.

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

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. Same-conversation lookup stays on the `vcc-brain-recall` / `vcc-brain-search` snapshot tools; the cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the setup-time project directory plus mutual peers; out-of-scope sessions are excluded, not downranked. OpenCode results require one `vcc-brain-helper recall-cross index` run on the machine first — ask the agent to run it; a cold index reports that instead of guessing. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed.

Declare peers in the project's `.vcc-brain/config.json`:

```jsonc
{ "peers": ["/home/jerome/checkouts/other-project"] }
```

Sharing is mutual: the other project must list this one back. Without a mutual declaration, recall stays scoped to the current project.

### Redaction

Memory, recall, search, cross-session excerpts, and compaction checkpoint bodies mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. Configure with `"vcc-brain": { "redact": {…} }` in `opencode.json`, merged over by the top-level `redact` block in `<project>/.vcc-brain/config.json`. `allows` takes exact values that must never mask, such as example keys or test fixtures.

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
- `VCC Brain Unavailable` or sidebar `Error`: see [Troubleshooting](../troubleshooting.md).
- Duplicate plugin failures after installing both the global package and a local dev build: OpenCode V2 cannot dedupe package identity. Remove one source with `opencode plugin remove`.
