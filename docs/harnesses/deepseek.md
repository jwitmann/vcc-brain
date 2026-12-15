# DeepSeek Harness

### Install

Requires Node.js `^24.22.3` or `>=26.13.1`, DeepSeek Harness `0.3.0-rc.2` or newer, and the [Helper](../../README.md#installation) installed.

```sh
vcc-brain-helper install deepseek
```

Add `--with-vcc` to also install the deterministic compaction engine (`dsh-compaction-vcc`) into the same profiles.

Helper attempts the default Web and Desktop profiles independently. Restart Web after installation. Desktop uses its own bundled runtime: launch Desktop once to initialize its profile, fully quit the application, then rerun the install command using Desktop's installed `dsh` command. You can also install VCC Brain from Desktop's Plugins page.

Install into another profile with DeepSeek's native command:

```sh
dsh plugin --profile <profile-name> add @jwitmann/vcc-brain-deepseek
```

### Verify

Web and Desktop display `VCC Brain Ready (vX.Y.Z)` beneath the active conversation's composer when the plugin is available.

In a new conversation, ask:

```text
Is VCC Brain guidance available to you? Give a brief outline of what it says.
```

The agent should confirm the guidance is loaded and outline the Brain, partitions, and memory-aware workflow. If it cannot, injection is not working.

### Commands

DeepSeek command names use hyphens:

- `/vcc-brain-user-init`
- `/vcc-brain-project-init`
- `/vcc-brain-index`

Run each in a new conversation. See [Getting Started](../getting-started.md#appendix-commands) for what each command does. Profiles without DeepSeek's interactive command service still receive the VCC Brain preamble but do not expose these commands.

Once the basics are running, see [Context Management](#context-management): host-driven compaction with per-session receipts. Off by default — enable it during project setup.

### Context Management

Long sessions must compact, and a plain summarizer rewrites your rules in the process — a restated rule is a different rule. The adapter shapes every compaction it requests so the summary references Brain paths instead of restating them, with durable findings written to the Brain first.

The adapter participates in host-driven compaction; there is no trim port. DeepSeek freezes agent-loop requests by host contract ("listeners read it, never rewrite it"), so request-view reduction has no legal seam — the host's own tool-result pruner owns that layer. There is no omission store and no `read_omitted`/`prune` tools on this adapter (`keepRecentTurns` is parsed for compatibility but reserved). Recovery reads the durable session log directly through `vcc-brain-recall` (seq, tool-result, or checkpoint restore) and `vcc-brain-search` (keyword or regex returning `(seq N)` pointers); checkpoint pointers address the host-readable log natively, so no snapshot file exists.

When session pressure or a completed run fires, the adapter requests compaction through the host's own compaction service — the same hook the host backend uses — so host policy stays authoritative. Verbatim deterministic compaction is a backend choice, not adapter code: [dsh-compaction-vcc](https://github.com/tingfeng-droid/dsh-compaction-vcc) installs as a drop-in for `dsh-compaction-basic` at the profile layer (`dsh plugin --profile <profile-name> add dsh-compaction-vcc`). Compact receipts attribute the engine from the session's compaction provenance (`vcc`, `shaped`, or `unknown`), reusing Core's receipt shapes in the session context log at `~/.vcc-brain/state/context-log/<sessionID>.log`.

Configuration is per project via `<project>/.vcc-brain/config.json`, using the same flat block names (no `vcc-brain` wrapper). All features default OFF; there is currently no profile-wide switch:

```json
{
  "contextManagement": {
    "enabled": true,
    "ratio": 0.8,
    "hardCapTokens": 250000,
    "compactOnComplete": true,
    "compactFloorTokens": 32000
  },
  "brainUpdates": {
    "enabled": true
  },
  "preambleRefresh": {
    "enabled": true
  }
}
```

Present fields merge over the profile defaults, so a project can flip one knob and inherit the rest. Invalid blocks warn once and fall back; unreadable files fall back silently. Brain-update reminders and preamble refreshes follow the same gates as the OpenCode adapter (fingerprint-era quiet, cold-cache timing) and fail closed without a Brain.

### Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk — independent from context management, disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "preambleRefresh": { "enabled": true } }`); present fields merge over the profile defaults.

Evaluation runs in the assemble hook after the cached preamble loads and re-renders only when the Brain fingerprint moved. The cold-cache gate reads the host's provider cache usage observed on assistant messages, and the size floor reads the host-measured estimate from the token meter — no tokenizer pass in either case. A post-compaction move skips both gates: compaction flushed the cache by construction. A refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble. An invalid block warns once and falls back to disabled.

### Brain Updates

Opt-in nudge to record durable knowledge — never an automatic Brain writer. Disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "brainUpdates": { "enabled": true, "toolCallThreshold": 25 } }`); present fields merge over the profile defaults.

Completed work is counted from the session's tool/call and tool/result join — exact pairing from the durable log, no tokenizer pass. The Brain fingerprint marks the baseline; each threshold crossing reminds once per fingerprint era and writes nothing to the Brain. If nothing durable emerged, the agent makes no edits; a Brain change resets the baseline, and the per-agent `maintenance` switch gates the reminder per agent (see [Per-Agent Preamble Policy](#per-agent-preamble-policy)). Every reminder appends one log-only receipt to the session context log (best-effort, never fails the request). An invalid block warns once and falls back to disabled.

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

Entries match the agent preset name, falling back to `main` for the primary agent and `subagent` for delegated children; `default` applies to every agent without its own entry, and is itself optional. `memoryContext: false` withholds the memory content — and its load-failure diagnostic too, since the agent had nothing to use. `maintenance: false` withholds the brain-update reminder. `guidance` is inline text (a string or array of strings); `guidanceFiles` are project-relative paths read at injection time. Combined guidance is capped at 8000 characters. Configure in `<project>/.vcc-brain/config.json` using the flat block names; present fields merge over the profile defaults. An invalid block warns once and falls back to defaults.

### Cross-Session Recall

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. Use `vcc-brain-search` for the current conversation; the cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the calling session's project plus mutual peers; out-of-scope sessions are excluded, not downranked. History syncs on demand at query time; ask the agent to run `vcc-brain-helper recall-cross index` once to warm the machine-wide index. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed. The tools work wherever the plugin is active, independent of the command service.

Declare peers in the project's `.vcc-brain/config.json`:

```jsonc
{ "peers": ["/home/jerome/checkouts/other-project"] }
```

Sharing is mutual: the other project must list this one back. Without a mutual declaration, recall stays scoped to the current project.

### Redaction

Memory, recall, search, and cross-session excerpts mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. When context management is enabled, VCC Brain appends its guidance to DeepSeek's compaction prompt; the host produces the summary and checkpoint, so `redact` does not operate on them. Configure with `redact` in the DeepSeek profile, merged over by the top-level `redact` block in `<project>/.vcc-brain/config.json`. The standalone tool bundle reads only the project block, per call. `allows` takes exact values that must never mask, such as example keys or test fixtures.

DeepSeek's own file-reading tools are outside the contract: they only mask where VCC Brain renders.

### Update

Rerun `vcc-brain-helper install deepseek`, or update a specific profile through DeepSeek:

```sh
dsh plugin --profile <profile-name> update @jwitmann/vcc-brain-deepseek
```

Fully quit Desktop before updating its profile and use Desktop's installed `dsh` command. Restart the affected profile after updating.

### Troubleshooting

- Web installs but Desktop does not: launch Desktop once, fully quit it, select Desktop's `dsh` command through **Manage dsh Command…**, then rerun the install. The npm-installed CLI cannot manage Desktop's profile. The Desktop Plugins page is an alternative.
- Commands are absent: the active profile does not provide DeepSeek's interactive command service. Preamble injection remains available.
- VCC Brain guidance is absent: rerun the profile installation command and restart that profile.
- Missing memory or load failures: see [Troubleshooting](../troubleshooting.md).
- An out-of-process ACP, SDK, Codex, or Claude Code delegated agent does not receive VCC Brain from its parent. Install the matching VCC Brain adapter in that delegated harness.
