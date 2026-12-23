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

Long sessions must compact, and a plain summarizer rewrites your rules in the process — a restated rule is a different rule. When a model summarizer runs (the `dsh-compaction-basic` backstop), Brain's `purpose: "compaction"` `llm/stream` wrapper appends guidance referencing Brain paths and the durable `vcc-brain-recall`/`vcc-brain-search` recovery path. Pairing with `dsh-compaction-vcc` instead compacts deterministically without an LLM summarizer: `dsh-compaction-vcc` moves and elides tokens with its own compiler and keeps originals addressable by `(seq N)` in the durable session log.

The adapter participates in host-driven compaction and never rewrites request-view context: DeepSeek freezes agent-loop `llm/stream` requests by host contract ("listeners read it, never rewrite it"). Durable tool-result reduction uses the host's `toolResultPruner` — invoked by the compaction backends inside pressure or overflow handling, and optionally by Brain's opt-in `pruneToolResults` turn-end pass below those thresholds (described below). There is no omission store and no `vcc-brain-read_omitted`/`vcc-brain-prune` tools on this adapter (`keepRecentTurns` is parsed for compatibility but reserved). Recovery reads the durable session log directly through Brain's `vcc-brain-recall` (seq, tool-result, or checkpoint restore) and `vcc-brain-search` (keyword or regex returning `(seq N)` pointers); checkpoint pointers address the host-readable log natively, so no snapshot file exists.

Opt-in active tool-result pruning (`pruneToolResults`, default `false`): when `contextManagement.enabled` and `pruneToolResults` are both true and an initialized Brain is available, a completed `turn/end` (`reason.kind === "completed"` only — failed or cancelled turns never prune) runs host `toolResultPruner.pruneSession(session)` if the host `tokenMeter` estimate is at least `max(pruneFloorTokens, floor(contextWindow * pruneThresholdRatio))` (defaults `16000` and `0.4`, below typical backend `thresholdRatio` values of 0.5 on `dsh-compaction-vcc` and 0.8 on `compaction-basic`). When `contextWindow` is unknown, the threshold falls back to `pruneFloorTokens`. Key facts:

- How results are shortened: host `pruneSession` replaces every current-surface tool result whose combined text exceeds the host pruner's own `thresholdChars` (default 8,192 code points) with head (`headChars`, default 4,096) + `\n\n[... tool result middle pruned ...]\n\n` + tail (`tailChars`, default 1,024). Pruning makes no model call and never touches frozen `llm/stream` arrays — the host appends adjacent `compaction/prune` shadow-price and `tool/result` `surfaceOp: replace` events durably.
- Recent-turn caveat: host `pruneSession` takes only `session` and has no keep-recent-turns filter, so it prunes every over-budget surface tool result, including results from the turn that just ended. `keepRecentTurns` does not protect them. If you want only very large outputs pruned, raise the host `tool-result-pruner` `thresholdChars` budget in your profile rather than relying on `pruneToolResults` to skip recent turns.
- Where the pruner comes from: resolved per session — when the session's agent scope is cached (`agentServices`, populated by `agent/created` or compaction service resolution), your preset's isolated `toolResultPruner` via DeepSeek's public `agentPresets.serviceFor` (honoring per-preset pruner character budgets), then `agent.ctx.get("toolResultPruner")`, else root capture; when no agent scope is cached yet, root capture is used directly. Never cached on failure, so late-starting services resolve on later turns.
- Recovery: originals stay in the append-only session log. Ask the agent to find them with `vcc-brain-search` (keywords or regex over the log returns `(seq N)` pointers) and restore with `vcc-brain-recall` (`seq` type, or `result` where a `result N` pointer applies) — or VCC's `search`/`recall` when `dsh-compaction-vcc`'s `tool-recall` row is installed. Brain's recall tools scrub replies through your `redact` policy. `vcc-brain-read_omitted` is not involved.
- Anti-repeat and failure handling: pruning is skipped while a compaction or another prune pass is in flight, during a direct `compactNow` attempt, or while a compaction intent is already stashed. After a pass returns a well-formed result (including a zero-prune pass), another pass requires at least 16,000 tokens (`PRUNE_RETRY_GROWTH_TOKENS`) of token growth above that pass's pre-prune estimate (a landed non-error compaction cut resets this baseline). If `pruneSession` throws, already-committed replacements remain durable, no `prune` receipt is written, and an in-memory-only cooldown (10 minutes plus the standard token-growth delta, never persisted to compaction's disk backoff file and never suppressing compaction) suppresses retries. Brain triggers are evaluated and committed on the re-measured **post-prune** estimate before the prune receipt write, so pruning that relieves pressure avoids a redundant compaction and receipt disk I/O never interleaves with trigger commit.
- Coexistence: active pruning runs in both backstop and `dsh-compaction-vcc` coexistence — under VCC Brain still stands down `ratio`/`hard-cap` compaction stashing, while `pruneToolResults` keeps tool-result pruning available below VCC's `thresholdRatio`.

Compaction always runs on the host backend that owns `ctx.compaction` (Brain never mounts a competing backend). Deterministic compaction is a backend choice, not adapter code: [dsh-compaction-vcc](https://github.com/tingfeng-droid/dsh-compaction-vcc) (`dsh plugin --profile <profile-name> add dsh-compaction-vcc` or `vcc-brain-helper install deepseek --with-vcc`). Brain recognizes a VCC-owned backend from runtime identities only — the resolved compaction service's declared constructor `SETTINGS_NAMESPACE === "compaction-vcc"` (including services inside preset isolate groups, reached via DeepSeek's public `agentPresets.serviceFor(agent, "compaction")` API) and `compaction/summary` `provider === "dsh-compaction-vcc"` — never profile paths or folder names. Behavior by mode:

- With `dsh-compaction-vcc` (`vccBackend` detected): `dsh-compaction-vcc` owns automatic pressure (`ratio`/`hard-cap`) and overflow cuts through its own `agent/pre-step` `auto` scheduler. Brain stands down its `ratio`/`hard-cap` trigger evaluation so it never double-drives pressure, and keeps `compactOnComplete` (`task-complete`) on when enabled (and keeps opt-in `pruneToolResults` tool-result pruning on when enabled). `task-complete` stashes at `turn/end` and compacts at idle (`agent/status`) via the backend's `compactNow` — a forced compaction that runs below backend `thresholdRatio` (so task-complete cuts are not refused for being under threshold). Note this also bypasses a disabled backend `auto` switch for `task-complete`: keep `dsh-compaction-vcc`'s `auto` enabled for pressure relief, and use manual `/compact` for on-demand cuts. Brain never compacts `task-complete` mid-loop.
- Backstop without VCC (`dsh-compaction-basic` or VCC not yet detected): Brain evaluates `ratio`/`hard-cap` pressure and `task-complete` at `turn/end` (pressure wins ties when both fire). Pressure intent dispatches on `agent/pre-step` (and idle) via `compactIfNeeded`, subject to backend pressure policy. `task-complete` intent also waits for idle and calls `compactNow` — compacting below ratio/floor threshold through `dsh-compaction-basic`'s LLM summarizer with Brain's compaction prompt guidance appended. `dsh-compaction-basic` with its default `auto: true` also schedules its own pressure cuts; Brain's backstop pressure is additional trigger intent through `compactIfNeeded`.

Idle enforcement details: an idle listener waits for any in-flight `turn/end` trigger stash before dispatching, and `task-complete` intent expires after 10 minutes if never enforced. If `compactNow` returns `null` (no useful range to cut) Brain clears the intent without arming failure backoff. `busy` (when the outer signal is not aborted) keeps non-expired intent for the next idle transition, while `cancelled` or an aborted signal clears intent; neither arms failure backoff. Real compaction faults (`changed`, `summary`, `commit`, `persistence`, or unexpected errors) persist a 10-minute failure backoff to disk that survives restarts. When Brain cannot reach `compactNow` directly on a service (or no service resolves), idle enforcement falls back to the host's own `/compact` command via `commands.execute` — `/compact` also runs `compactNow` inside `command-compact`'s scope (so it works even when an isolated preset hides `compaction` from plugin scopes). `/compact` reporting `"No compactable history yet."` clears intent cleanly without recording a cut or failure backoff.

Compact receipts attribute the engine from session provenance (`engine: "vcc"` when `compaction/summary` `provider` is `dsh-compaction-vcc`, `"shaped"` for other model summarizer providers, `"unknown"` when no summary was observed) and carry `trigger: "task-complete"` for Brain's matched task-complete cuts (`"manual"` for backend self-scheduled or user cuts), written to `~/.vcc-brain/state/context-log/<sessionId>.log` when context management is enabled. Active pruning writes separate `kind: "prune"` receipts (`trigger: "threshold"`, `tokens` pre-pass estimate, `removed` host-meter token drop, `pruned` replacement count, `charsRemoved` code points) only when at least one tool result was replaced; they never mark compaction triggers as fired on restart, and backend-initiated prunes inside `compactIfNeeded` do not write Brain `prune` receipts.

Per-session recall in coexistence: Brain's `vcc-brain-recall` and `vcc-brain-search` (loader row `id: vcc-brain-tool-recall`) mount and stay active in every mode alongside VCC's `recall` and `search` tools (VCC's `tool-recall` row) and `/recall` command when VCC's rows are installed. Both sets address the same append-only `event.seq` session log: Brain's pair masks secrets through your `redact` policy, while VCC's own `recall`/`search` tools follow VCC's behavior. The namespaced `vcc-brain-tool-recall` loader row id prevents collisions with `id: tool-recall` rows in `dsh-compaction-vcc` bundles or manual profile patches (`id: tool-recall` for Brain was retired; `packages/deepseek/cordis.patch.yml` and `dsh --dump-config` both confirm `vcc-brain-tool-recall` and VCC's `tool-recall` coexist). Cross-session recall (`vcc-brain-search-sessions` and `vcc-brain-recall-session`) stays active in every mode.

Configuration is per project via `<project>/.vcc-brain/config.json`, using the same flat block names (no `vcc-brain` wrapper). All features default OFF; there is currently no profile-wide switch:

```json
{
  "contextManagement": {
    "enabled": true,
    "ratio": 0.8,
    "hardCapTokens": 250000,
    "compactOnComplete": true,
    "compactFloorTokens": 32000,
    "pruneToolResults": false,
    "pruneThresholdRatio": 0.4,
    "pruneFloorTokens": 16000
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

Memory, recall, search, and cross-session excerpts mask secret-shaped values by default before they enter a turn; restores keep their structure with only values masked. When context management is enabled and a model summarizer runs (`dsh-compaction-basic` or another LLM backend), VCC Brain appends its guidance to the `purpose: "compaction"` request; the host produces the summary and checkpoint, so `redact` does not operate on them. Deterministic `dsh-compaction-vcc` cuts compile locally without a model prompt. Configure with `redact` in the DeepSeek profile, merged over by the top-level `redact` block in `<project>/.vcc-brain/config.json`. The standalone tool bundle reads only the project block, per call. `allows` takes exact values that must never mask, such as example keys or test fixtures.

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
