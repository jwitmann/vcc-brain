# DeepSeek Harness

### Install

Requires Node.js `^24.22.3` or `>=26.13.1`, DeepSeek Harness `>=0.3.0-rc.2 <0.5.0-0`, and the [Helper](../../README.md#installation) installed.

```sh
vcc-brain-helper install deepseek
```

Add `--with-vcc` to also install the deterministic compaction engine (`dsh-compaction-vcc`) into the same profiles.

Helper attempts the default Web and Desktop profiles independently. Restart Web after installation. Desktop uses its own bundled runtime: launch Desktop once to initialize its profile, fully quit the application, then rerun the install command using Desktop's installed `dsh` command. You can also install VCC Brain from Desktop's Plugins page.

Install into another profile with Helper's `--profile <name>` option or DeepSeek's native command (`--with-vcc` works with `--profile`, and Helper prints a `baseUrl` preset-takeover caution for non-`web`/`desktop` targets on DSH `0.4.0-rc.2` + `dsh-tui`):

```sh
vcc-brain-helper install deepseek --profile <profile-name>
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
- Which pruner budgets apply: your preset's own `toolResultPruner` is used first when your session's preset isolates one (honoring per-preset `thresholdChars`, `headChars`, and `tailChars`), then the session agent's `toolResultPruner` if mounted there, then the profile root pruner. If no session-specific pruner scope is available yet, the root pruner runs. Pruner lookup is retried on each turn, so a pruner that starts later is picked up without restarting.
- Recovery: originals stay in the append-only session log. Ask the agent to find them with `vcc-brain-search` (keywords or regex over the log returns `(seq N)` pointers) and restore with `vcc-brain-recall` (`seq` type, or `result` where a `result N` pointer applies) — or VCC's `search`/`recall` when `dsh-compaction-vcc`'s `tool-recall` row is installed. Brain's recall tools scrub replies through your `redact` policy. `vcc-brain-read_omitted` is not involved.
- Anti-repeat and failure handling: pruning is skipped while a compaction or another prune pass is in flight, during a direct `compactNow` attempt, or while a compaction intent is already stashed. After a pass that runs cleanly (including one that replaces 0 results), another pass needs at least 16,000 more tokens above that pass's pre-prune estimate; a non-error compaction cut resets that baseline. If `pruneSession` throws or returns malformed output, replacements it already committed stay in place, no `prune` receipt is written for that pass, and retries stay suppressed until **both** 10 minutes have elapsed since the failure **and** tokens have grown by at least `min(floor(contextWindow * 0.1), 25000)` (25,000 when `contextWindow` is missing or `<= 0`) above the failed pass's pre-prune estimate — tracked in memory only (cleared on restart), never written to compaction's disk failure backoff and never suppressing compaction. Pressure compaction triggers are evaluated on the re-measured **post-prune** token count, so pruning that relieves pressure avoids a redundant compaction.
- Coexistence: active pruning runs in both backstop and `dsh-compaction-vcc` coexistence — under VCC Brain still stands down `ratio`/`hard-cap` compaction stashing, while `pruneToolResults` keeps tool-result pruning available below VCC's `thresholdRatio`.

Compaction always runs on the host backend that owns `ctx.compaction` (Brain never mounts a competing backend). Deterministic compaction is a backend choice, not adapter code: [dsh-compaction-vcc](https://github.com/tingfeng-droid/dsh-compaction-vcc) (`dsh plugin --profile <profile-name> add dsh-compaction-vcc` or `vcc-brain-helper install deepseek --with-vcc`). Brain recognizes a VCC-owned backend from runtime identities only — the resolved compaction service's declared constructor `SETTINGS_NAMESPACE === "compaction-vcc"` (including services inside preset isolate groups, reached via DeepSeek's public `agentPresets.serviceFor(agent, "compaction")` API) and `compaction/summary` `provider === "dsh-compaction-vcc"` — never profile paths or folder names. Behavior by mode:

- With `dsh-compaction-vcc` (`vccBackend` detected): `dsh-compaction-vcc` owns automatic pressure (`ratio`/`hard-cap`) and overflow cuts through its own `agent/pre-step` `auto` scheduler. Brain stands down its `ratio`/`hard-cap` trigger evaluation so it never double-drives pressure, and keeps `compactOnComplete` (`task-complete`) on when enabled (and keeps opt-in `pruneToolResults` tool-result pruning on when enabled). `task-complete` stashes at `turn/end` and compacts at idle (`agent/status`) via the backend's `compactNow` — a forced compaction that runs below backend `thresholdRatio` (so task-complete cuts are not refused for being under threshold). Note this also bypasses a disabled backend `auto` switch for `task-complete`: keep `dsh-compaction-vcc`'s `auto` enabled for pressure relief, and use manual `/compact` for on-demand cuts. Brain never compacts `task-complete` mid-loop.
- Backstop without VCC (`dsh-compaction-basic` or VCC not yet detected): Brain evaluates `ratio`/`hard-cap` pressure and `task-complete` at `turn/end` (pressure wins ties when both fire). Pressure intent dispatches on `agent/pre-step` (and idle) via `compactIfNeeded`, subject to backend pressure policy. `task-complete` intent also waits for idle and calls `compactNow` — compacting below ratio/floor threshold through `dsh-compaction-basic`'s LLM summarizer with Brain's compaction prompt guidance appended. `dsh-compaction-basic` with its default `auto: true` also schedules its own pressure cuts; Brain's backstop pressure is additional trigger intent through `compactIfNeeded`.

Idle enforcement details: an idle listener waits for any in-flight `turn/end` trigger stash before dispatching, and `task-complete` intent expires after 10 minutes if never enforced. Brain's `task-complete` uses the session's own preset compaction engine (including preset-isolate engines via `agentPresets.serviceFor`): if the session's bound preset intentionally mounts no compaction engine (such as reviewer-only presets), Brain never borrows the profile root compaction engine for `task-complete` and clears the intent cleanly instead. If a preset declares a compaction engine whose isolate service has not started yet, Brain keeps the stash for a later idle within the 10-minute TTL rather than falling back to the root engine. If `compactNow` returns `null` (no useful range to cut) Brain clears the intent without arming failure backoff. `busy` (when the outer signal is not aborted) keeps non-expired intent for the next idle transition, while `cancelled` or an aborted signal clears intent; neither arms failure backoff. A deterministic non-shrink refusal from the engine (`summary` error whose wrapped cause chain reports `compiled checkpoint is not smaller than the shadowed content`) is treated as a span-economics no-op, not a fault: intent is cleared without writing failure backoff to disk or memory, and the stashed `fired` stamp stays live so Core growth dedup prevents retry storms until real token growth (after a restart, a still-tiny span is re-checked at most once per process and re-deduped). Real compaction faults (`changed`, `commit`, `persistence`, `summary` errors that are not the non-shrink refusal, or unexpected errors) persist a 10-minute failure backoff to disk that survives restarts, and roll back this attempt's `triggerState.fired` stamp (when it still equals this attempt's estimate) so live `fired` matches restart-hydrated `fired` (failed cuts write no `compact` receipt); the persisted failure backoff still blocks retries during the cooldown and growth band both live and after restart. When Brain cannot reach `compactNow` directly on a service (or no service resolves), idle enforcement falls back to the host's own `/compact` command via `commands.execute` — `/compact` also runs `compactNow` inside `command-compact`'s scope (so it works even when an isolated preset hides `compaction` from plugin scopes). `/compact` reporting `"No compactable history yet."` clears intent cleanly without recording a cut or failure backoff.

Compact receipts attribute the engine from session provenance (`engine: "vcc"` when `compaction/summary` `provider` is `dsh-compaction-vcc`, `"shaped"` for other model summarizer providers, `"unknown"` when no summary was observed) and carry `trigger` as `"task-complete"`, `"ratio"`, or `"hard-cap"` for Brain's TTL-matched cuts (`"manual"` for backend self-scheduled or user cuts and expired or unrecorded intents), written to `~/.vcc-brain/state/context-log/<sessionId>.log` when context management is enabled. On TTL-matched Brain receipts `summarized` is the pre-cut dispatch estimate (so `triggerState.fired` after a restart hydration matches the live session); on `"manual"` receipts `summarized` is the post-cut measured session total. Active pruning writes separate `kind: "prune"` receipts (`trigger: "threshold"`, `tokens` pre-pass estimate, `removed` host-meter token drop, `pruned` replacement count, `charsRemoved` code points) only when at least one tool result was replaced; they never mark compaction triggers as fired on restart, and backend-initiated prunes inside `compactIfNeeded` do not write Brain `prune` receipts. The log is JSON Lines (one JSON object per line): besides `compact` and `prune`, context management also writes `refusal` lines (`"reason": "brain-unavailable"`) when Brainless, and `preambleRefresh` or `brainUpdates` write their own `refresh` and `brain-reminder` lines.

Per-session recall in coexistence: Brain's `vcc-brain-recall` and `vcc-brain-search` (loader row `id: vcc-brain-tool-recall`) mount and stay active in every mode alongside VCC's `recall` and `search` tools (VCC's `tool-recall` row) and `/recall` command when VCC's rows are installed. Both sets address the same append-only `event.seq` session log: Brain's pair masks secrets through your `redact` policy, while VCC's own `recall`/`search` tools follow VCC's behavior. The namespaced `vcc-brain-tool-recall` loader row id prevents collisions with `id: tool-recall` rows in `dsh-compaction-vcc` bundles or manual profile patches (`id: tool-recall` for Brain was retired; `packages/deepseek/cordis.patch.yml` and `dsh --dump-config` both confirm `vcc-brain-tool-recall` and VCC's `tool-recall` coexist). Cross-session recall (`vcc-brain-search-sessions` and `vcc-brain-recall-session`) stays active in every mode.

Configure context management per project in `<project>/.vcc-brain/config.json` (legacy `<project>/.operator/config.json` is used only when the primary path fails `stat`, such as when it does not exist — if reading the selected file fails, base defaults are used without trying legacy), using a flat top-level `"contextManagement"` block with no `"vcc-brain"` wrapper. `contextManagement.enabled` (default `false`) is the master switch and requires an initialized Brain (`/vcc-brain-user-init` or `/vcc-brain-project-init`); when Brain is unavailable, context management does not act and writes one `refusal` receipt (`"reason": "brain-unavailable"`) per session. Saving `.vcc-brain/config.json` takes effect on the next turn automatically — the adapter re-reads it on mtime/size change, so config edits never need a profile restart. To turn context management on with default thresholds (and optional pruning off):

```json
{
  "contextManagement": {
    "enabled": true
  }
}
```

Each `contextManagement` key, its default, and its scope:

- `enabled` (boolean, default `false`): master switch for Brain context management on DSH. When `false`, none of the triggers or pruning below run.
- `ratio` (number in `(0, 1]`, default `0.8`): window-ratio pressure check `estimatedTokens / contextWindow > ratio` (strictly greater, for positive `contextWindow`) for backstop pressure compaction. Under `dsh-compaction-vcc` Brain stands down `ratio` stashing, so editing `ratio` has no effect there — tune `dsh-compaction-vcc`'s `thresholdRatio` in your profile instead. Under `dsh-compaction-vcc` >= 2.3.0 automatic preset takeover, preset instances get engine options from `config.engineConfig` on the `compaction-vcc-preset-takeover` row (merged over built-in defaults, e.g. `config: { engineConfig: { thresholdRatio: 0.4 } }`), while the host `compaction-vcc` row's `config` only tunes the host-plane fallback engine. If you enable `pruneThresholdRatio` (`pruneToolResults` defaults to `false`), keep it below the preset's effective `thresholdRatio`.
- `hardCapTokens` (finite number `>= 0`, default `250000`): absolute token-cap pressure check `estimatedTokens > hardCapTokens` (strictly greater), also backstop only (stood down under `dsh-compaction-vcc`).
- `compactOnComplete` (boolean, default `true` once `enabled` is `true`): after a completed turn at or above `compactFloorTokens`, stash a `task-complete` compaction intent and enforce it at idle via `compactNow`. Runs in both backstop and `dsh-compaction-vcc` modes.
- `compactFloorTokens` (finite number `>= 0`, default `32000`): minimum whole-session token estimate before a `task-complete` compaction is stashed. Whole-session floor only — a session can clear it while holding very little compactable history above its tail.
- `compactTailReserveTokens` (finite number `>= 0`, default `20000`): generic Brain-side tail token budget reserved for the pre-dispatch `task-complete` span estimate (independent of any backend's own retention setting). Brain estimates the compactable span from the host meter's per-node token pricing outside this suffix budget, conservatively excluding the leading surface node (system prompt head), and falls back to `estimate - compactTailReserveTokens` when node pricing is unavailable.
- `compactMinSpanTokens` (finite number `>= 0`, default `8000`): minimum estimated compactable span outside `compactTailReserveTokens` required to stash `task-complete`. Skipping happens at stash time (no `compactNow` call and no engine error marker); pressure triggers are unaffected. Set to `0` to disable the span floor (e.g. with tiny test fixtures).
- `pruneToolResults` (boolean, default `false`): opt-in active tool-result pruning through the host `toolResultPruner` described above. Runs in both backstop and `dsh-compaction-vcc` modes.
- `pruneThresholdRatio` (number in `(0, 1]`, default `0.4`): pruning threshold ratio used in `max(pruneFloorTokens, floor(contextWindow * pruneThresholdRatio))` (falls back to `pruneFloorTokens` when `contextWindow` is missing, non-finite, or `<= 0`). Set it below your active backend's compaction `thresholdRatio` (`dsh-compaction-vcc` default `0.5` unless overridden by preset takeover `engineConfig`, `compaction-basic` default `0.8`) if you want pruning to relieve pressure before compaction.
- `pruneFloorTokens` (finite number `>= 0`, default `16000`): minimum host token estimate before a pruning pass can start. Separate from the fixed 16,000-token growth band between passes.
- `keepRecentTurns` (integer `>= 0`, default `3`): parsed and validated for config compatibility, but reserved on DSH — filters nothing (there is no request-view trim, and host `pruneSession` takes no turn filter).

Fields you set in project `contextManagement` merge over the base defaults, so `{ "contextManagement": { "enabled": true } }` inherits every other default above. For a profile-wide base across all projects in that profile, you can also set `config` on the `vcc-brain` loader row in your profile's `cordis.patch.yml` (applied after bundle layers):

```yaml
- id: vcc-brain
  config:
    contextManagement:
      enabled: true
```

Project `<project>/.vcc-brain/config.json` then overrides individual fields of that profile `config` layer per project. At the Cordis patch layer itself, though, a patch's `config` replaces the targeted row's **whole** `config` object rather than deep-merging keys, so keep any other VCC Brain profile options you set (`redact`, `agents`, `brainUpdates`, `preambleRefresh`) in that same `config` mapping rather than adding a second `- id: vcc-brain` entry. You never need `cordis.patch.yml` for per-project setup — `.vcc-brain/config.json` alone is sufficient, and its edits never restart anything. On default DSH profiles (HMR enabled by `dsh-base`), `cordis.patch.yml` edits apply automatically by restarting this plugin in-process (re-invoking `apply` without a full profile restart); only profiles with HMR disabled need a full profile restart.

Validation and failure granularity: `ratio` and `pruneThresholdRatio` must be in `(0, 1]`; `hardCapTokens`, `compactFloorTokens`, `compactTailReserveTokens`, `compactMinSpanTokens`, and `pruneFloorTokens` must be finite numbers `>= 0`; `keepRecentTurns` must be an integer `>= 0`; booleans must be `true` or `false`. Validation is per block, not per key. If any value inside a project's `contextManagement` block is invalid, the whole project `contextManagement` block is dropped and the base `contextManagement` block is used — so a bad `pruneThresholdRatio` also discards `enabled: true` written in the same project block. DSH then logs `vcc-brain: ignoring invalid project config at <path>: ...` through the plugin logger (`context.logger.warn`) once per file content change and stays quiet on later turns until the file changes again. Invalid JSON drops the whole project config file to base defaults with the same warning (legacy is not tried). Missing files (or candidates that fail `stat`) try the next candidate and fall back to base defaults silently if none is found; a selected file that fails to read falls back to base defaults silently without trying legacy. Invalid profile `config:` logs `vcc-brain: ignoring invalid config: ...` once per plugin activation and falls back to the built-in profile defaults (`contextManagement.enabled`, `brainUpdates.enabled`, and `preambleRefresh.enabled` false, `redact` on). Fix `.vcc-brain/config.json` and the next turn picks up the corrected values.

### Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk — independent from context management, disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "preambleRefresh": { "enabled": true } }`); present fields merge over the profile defaults.

Evaluation runs in the assemble hook after the cached preamble loads and re-renders only when the Brain fingerprint moved. The cold-cache gate reads the host's provider cache usage observed on assistant messages, and the size floor reads the host-measured estimate from the token meter — no tokenizer pass in either case. A post-compaction move skips both gates: compaction flushed the cache by construction. A refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble. An invalid block warns once per file change (`vcc-brain: ignoring invalid project config at ...`) and falls back to its base block (off by default unless profile `config` enabled it).

### Brain Updates

Opt-in nudge to record durable knowledge — never an automatic Brain writer. Disabled by default, with its own switch. Prefer `<project>/.vcc-brain/config.json` (`{ "brainUpdates": { "enabled": true, "toolCallThreshold": 25 } }`); present fields merge over the profile defaults.

Completed work is counted from the session's tool/call and tool/result join — exact pairing from the durable log, no tokenizer pass. The Brain fingerprint marks the baseline; each threshold crossing reminds once per fingerprint era and writes nothing to the Brain. If nothing durable emerged, the agent makes no edits; a Brain change resets the baseline, and the per-agent `maintenance` switch gates the reminder per agent (see [Per-Agent Preamble Policy](#per-agent-preamble-policy)). Every reminder appends one log-only receipt to the session context log (best-effort, never fails the request). An invalid block warns once per file change (`vcc-brain: ignoring invalid project config at ...`) and falls back to its base block (off by default unless profile `config` enabled it).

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

Entries match the agent preset name, falling back to `main` for the primary agent and `subagent` for delegated children; `default` applies to every agent without its own entry, and is itself optional. `memoryContext: false` withholds the memory content — and its load-failure diagnostic too, since the agent had nothing to use. `maintenance: false` withholds the brain-update reminder. `guidance` is inline text (a string or array of strings); `guidanceFiles` are project-relative paths read at injection time. Combined guidance is capped at 8000 characters. Configure in `<project>/.vcc-brain/config.json` using the flat block names; present fields merge over the profile defaults. An invalid block warns once per file change (`vcc-brain: ignoring invalid project config at ...`) and falls back to its base block (the built-in permissive default policy unless profile `config` set `agents`).

### Cross-Session Recall

Beyond the curated Brain, the agent can search the raw text of past sessions. `vcc-brain-search-sessions` takes keywords and returns matching turns with their stored session ids; `vcc-brain-recall-session` restores one indexed session's full turns by id, optionally a single turn by sequence number. Use `vcc-brain-search` for the current conversation; the cross-session pair never reads the live session. A bare session id, with or without its harness prefix, resolves directly to that session.

Search scope is the calling session's project plus mutual peers; out-of-scope sessions are excluded, not downranked. Search and recall are read-only over already-indexed sessions and never sync inline; indexing happens automatically in the background whenever a query or recall finds the index more than 30 seconds stale and no index run is already active. On a brand-new machine or right after a turn, a result may briefly report that indexing is still in the background before fresh matches appear — there is nothing to run by hand. The index lives local-only under `~/.vcc-brain/state/recall-index/` (directory `0700`, file `0600`) with 30-day retention, and the agent can explicitly forget a superseded session. Sessions carrying exactly the title `[no-recall]` are never indexed. The tools work wherever the plugin is active, independent of the command service.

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
- Context management silently never runs: check that `contextManagement.enabled` is `true` in `<project>/.vcc-brain/config.json` and that an initialized Brain exists. If Brain is unavailable, check `~/.vcc-brain/state/context-log/<sessionID>.log` for a JSON line with `"kind": "refusal"` and `"reason": "brain-unavailable"`. Also check DSH logs for `vcc-brain: ignoring invalid project config at ...` — one invalid key drops the whole project `contextManagement` block back to its base block (profile `config` values, or built-in defaults when no profile override applies).
- `ratio` or `hardCapTokens` edits change nothing under `dsh-compaction-vcc`: expected in coexistence — Brain stands down its `ratio`/`hard-cap` pressure stashing when `dsh-compaction-vcc` owns the compaction backend. Adjust `thresholdRatio` in the profile's backend config — on `compaction-vcc-preset-takeover`'s `config.engineConfig` for preset instances under 2.3.0 preset takeover, or on the `dsh-compaction-vcc` / `compaction-vcc` row's `config` for the host-plane engine (and verify `auto` if you expect automatic pressure cuts; Brain's `task-complete` idle cuts are separate). `ratio` and `hardCapTokens` apply only in backstop mode.
- Pruning is on but writes no `prune` receipts: a pass runs only when host tokens are at least `max(pruneFloorTokens, floor(contextWindow * pruneThresholdRatio))` on a completed turn with Brain available and no compaction already pending. Even then, host `pruneSession` replaces only surface tool results larger than its `thresholdChars` (default 8,192 code points): if every current-surface tool result is at or below that budget, a clean pass replaces 0 results and writes no `prune` receipt. Between clean passes, another pass also needs 16,000 tokens of growth above the last clean pass's pre-prune estimate (a non-error compaction cut resets that baseline), and a failed prune also holds retries during its in-memory failure cooldown. Backend-initiated prunes inside `compactIfNeeded` write host `compaction/prune` session events, not Brain `prune` receipts.
- A tool result was shortened even though its turn just finished: host `pruneSession` has no recent-turn filter and replaces every over-`thresholdChars` result (keeping head 4,096 + marker + tail 1,024 code points). Raise `thresholdChars` on host `tool-result-pruner` if you only want very large outputs shortened. To restore the original text right now, ask the agent to find it with `vcc-brain-search` and restore it with `vcc-brain-recall` (originals stay in the append-only session log; VCC `search`/`recall` also read the same log when `dsh-compaction-vcc` recall is installed).
- `task-complete` compaction has not run yet: `task-complete` stashes on completed `turn/end` at or above `compactFloorTokens` (default 32,000) when the estimated compactable span outside `compactTailReserveTokens` is also at least `compactMinSpanTokens` (default 8,000), and compacts at idle, never mid-loop while the agent is still working. It is also skipped on presets that mount no compaction engine of their own (Brain never borrows the root engine for `task-complete`), or held back while a preset's declared compaction isolate service is still starting. It expires after 10 minutes if never enforced. Deterministic non-shrink refusals are not recorded as failures (live retries stay deduped by `fired` until token growth); real compaction faults persist a 10-minute failure backoff to disk and roll back the attempt's `fired` stamp, so check session logs for that error before retrying manually with `/compact`.
