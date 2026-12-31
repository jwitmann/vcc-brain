# OpenCode V2 Adapter Implementation

Last Updated: December 31, 2026

How `@jwitmann/vcc-brain-opencode-v2` binds the general adapter contract as the default OpenCode integration. V2 is an incompatible plugin platform and therefore remains a separate package; the unversioned npm package and source directory still belong to legacy V1. Behavioral deviations are recorded against [`../reference/implementation.md`](../reference/implementation.md), not other bindings.

## Package

Install with:

```text
vcc-brain-helper install opencode
```

`install opencode --with-vcc` additionally installs the `opencode-vcc-compaction` engine through OpenCode's own plugin command and reports both results; `--without-vcc` installs the brain plugin with no engine reminder.

The package exports server, RPC contract, and TUI entrypoints.

`install opencode-v2` is an undocumented compatibility alias: accepted for existing callers but omitted from help and user-facing installation examples. The default installer does not remove or migrate existing registrations. All workspace OpenCode development and release commands target this adapter.

The TUI bundle must compile JSX with OpenTUI's Solid build transform and keep `solid-js`, `@opentui/solid`, and `@opentui/core` external so slot components share the terminal host's Solid owner and OpenTUI renderer. Ordinary JSX compilation evaluates dynamic status text only at mount; bundling a second renderer crashes slot rendering with `No renderer found`.

## Preamble Injection

- Load and render through core once per OpenCode `sessionID`, cache the complete normal or diagnostic result, and inject that same result into every model call for the session.
- Use V2's outgoing model-boundary `session.hook("context")`; context changes are built from hook `messages` into `ai.request` without being written back to session history on current host builds (`session/model-request.ts` `prepare`/`primary` and `runner/llm.ts`), so hook replacements reapply on each request after compaction or new turns.
- Renderable partition failures inject the diagnostic preamble and show one recovery toast per session. Unexpected rendering failures show an error toast and abort the model call with the underlying cause.
- Resolve the context-hook `event.agent` against the shared `agents` policy (core `agent-policy`): per-agent `memoryContext` / `maintenance` switches plus `guidance` / `guidanceFiles`, with the `default` entry covering unnamed agents. An agent with `memoryContext: false` receives no memory content and no load-failure diagnostic; a guidance-only agent receives just its own tagged section. File paths resolve against the session project directory at setup; failures warn once and drop the file. Absent block or no match means the permissive default.

```jsonc
{
  "vcc-brain": {
    "agents": {
      "reviewer": { "memoryContext": false, "maintenance": false },
      "researcher": {
        "memoryContext": false,
        "guidanceFiles": ["./.vcc-brain/agents/researcher.md"]
      }
    }
  }
}
```

Per-project overrides merge per agent over the setup policies, so a partial per-agent entry preserves the sibling fields from the base. An invalid block warns and keeps that block while valid siblings still merge.

## Commands

Register `vcc-brain:user-init`, `vcc-brain:project-init`, and `vcc-brain:index`. Each command admits instructions for the agent to check the Helper version, upgrade when outdated, run the corresponding workflow operation, and handle failures in the current conversation.

## TUI Status

- Show `VCC Brain Connecting... (detail)` while the TUI verifies the active server plugin, `VCC Brain Ready (detail)` after a successful status query, and `VCC Brain Unavailable (detail)` after failure. Place this compact indicator in the built-in home footer status row; keep partition details in the session sidebar.
- Use `Local Build` for local packages and `vX.Y.Z` for installed packages.
- Show User, Private, and Shared as Checking, Loaded, Uninitialized, or Error in the session sidebar, with guidance to ask the agent to diagnose VCC Brain loading when needed.
- Cache status per V2 location. Query the resolved location when the initial home screen receives it, and refresh after a top-level session transitions from active to idle. Ignore subagent idle transitions.
- Retry status after server reconnection. The server is authoritative because project memory may be remote from the TUI process. Resolve `context.client.rpc(VccBrainNotifications)` per refresh instead of capturing it at setup: newer hosts expose `context.client` as a getter returning the renewed client after reconnect, while older hosts expose the same property. A forced refresh (reconnect or idle transition) supersedes an in-flight status query so a hung pre-reconnect client cannot block it, and responses from superseded requests are ignored.

## RPC And Notifications

The server registers one typed plugin RPC contract. Its `status` method loads the location-scoped memory status through core and returns the display detail plus partition states. Its `toast` event carries recovery and fatal preamble notifications to each connected TUI. The TUI validates event data before showing a 10-second native toast.

## Native Update

OpenCode 2 owns plugin update checks and installation through `opencode plugin check` and `opencode plugin update`. VCC Brain does not mutate OpenCode's package cache or auto-update its own plugin. Helper's `install opencode` remains the installation path.

## Context Management

Opt-in request-view reduction for long sessions. Disabled by default; vanilla preamble and command behavior is unchanged while disabled. Requires an initialized Brain: without one the feature stays off and records one refusal receipt per session.

All keys live under `vcc-brain.contextManagement` in the plugin entry's `options`. Absent means the defaults (disabled); a present block with a wrong-typed value fails loudly with an error toast, never a silent fallback. The legacy `operator` key is still accepted when `vcc-brain` is absent:

```jsonc
{
  "vcc-brain": {
    "contextManagement": {
      "enabled": false,
      "ratio": 0.8,
      "hardCapTokens": 250000,
      "keepRecentTurns": 3,
      "compactOnComplete": true,
      "compactFloorTokens": 32000
    }
  }
}
```

`ratio` trims past that fraction of the model's declared window, `hardCapTokens` trims past that absolute size and backstops an unknown window, `keepRecentTurns` excludes the most recent assistant turns from trimming, `compactOnComplete` compacts at the end of successful runs, and `compactFloorTokens` skips end-of-run compaction below that size.

Trim replaces bulky completed tool outputs with omission notices and stores the originals on disk, recoverable in the same session through the `vcc-brain-read_omitted` tool. Tool-call inputs are never trimmed under any host version: on 2026-11-30 host builds persisted hook-mutated requests into session history (session `ses_dd99b76fdffekZI9778V4T9ux1` stored a `write` input literally set to `{"content":"[Omitted]"}` and the next turn's agent copied it into a live `write`, producing a 9-byte file), and executable input fields must never carry placeholders even on builds that do not persist them. Pending, running, and errored tool calls, user messages, and the injected preamble are never trimmed. Receipts, failures, and refusals append one JSON line each to `~/.vcc-brain/state/context-log/<sessionID>.log`, never silent.

Context size estimates use a ratio-calibrated local estimator rather than a positional prefix anchor: `ContextEstimator` stores `{ providerTotalTokens, outboundLocalTokens }` anchored on each finished step's `input + cacheRead + cacheWrite` divided by the last context-hook outbound local token count (`session.lastOutboundLocalTokens`, recorded on every context pass including below-threshold ones; null in refresh-only mode where scale stays 1 to avoid a per-request tokenizer pass; the write-only `lastMessageCount` field is removed), clamped to `ESTIMATOR_SCALE_MIN = 0.5` and `ESTIMATOR_SCALE_MAX = 4.0`, with scale `1` when unanchored or invalid. Pre-trim `estimatedTokens` (`scaleTokens` over untrimmed local message tokens, stored in `session.lastEstimate`) and post-trim `estimateAfterTrim` (`estimatePostTrimTokens` scaling `max(0, untrimmedLocal - removedTokens)` by the same scale, never subtracting unscaled local tokens from a scaled estimate) measure untrimmed host `event.messages` consistently even when prior trims changed only the outgoing request. Local tokenization is total over arbitrary message text: literal special-token strings such as `<|endoftext|>` are counted as ordinary text and never throw (tool output can contain them). Trigger decisions use calibrated `estimatedTokens` (`evaluateTrigger` is pure; `decision.state` is not assigned to `session.triggerState` until commit). Compaction forwarding and failure-backoff checks (`shouldSuppressCompactionRequest`) run against calibrated `estimateAfterTrim`, and `requestCompaction(sessionID, cause)` returns `boolean` (`false` when stale, dropped by `forwardCompactionRequest` stand-down, or `requestSessionCompaction` finds `session.compact` missing or an unexpired `pendingCauses` entry). A `kind: "trim"` receipt and `session.triggerState = decision.state` commit together only when `trimResult.omissionCount > 0 || compactionForwarded` (receipt `tokens` = `estimatedTokens`, `removed`/`omissions` = totals); zero-effect passes write no trim receipt and leave dedup state unchanged. `requestSessionCompaction` returns `true` only when it dispatches `session.compact` (`events.ts` `task-complete` caller ignores the return). Non-`"manual"` `CompactReceipt.summarized` records `max(0, session.triggerState.fired[cause] ?? session.lastEstimate ?? estimatedTokens)` (read from the committed trigger stamp itself, not `session.lastEstimate` which also updates on non-committing passes, so interleaved passes cannot drift `summarized` away from live `fired[cause]`) so restart hydration (`ensureSessionHydrated` seeding `fired` from trim `tokens` and non-manual compact `summarized`) matches live `triggerState`; `"manual"` receipts keep the compaction-time calibrated estimate. `isContextStale` guards run after `ensureSessionHydrated`, `resolveWindowTokens`, inside `trimRequest` after `storeOmissions` and between sweeps, and before `triggerState` commit in `context.ts`, and after `ensureSessionHydrated`, `failureBackoffClear`, and `consumeStagedAnchor` before `pendingCauses` deletion or compaction receipts in `compaction.ts`.

Live `cache-step` telemetry (`packages/opencode-v2/src/cache-step.ts`, full contract in [`../cache-step-telemetry.md`](../cache-step-telemetry.md)): while `contextManagement.enabled` is true and Brain is available for the session, Brain captures the outbound request baseline (`event.system` plus post-trim `event.messages` and `tools` signature) at the exit of its `context` hook `finally` and pairs it once with the next `session.step.ended` arriving on `registerCompletionTrigger`'s event stream, appending one `kind: "cache-step"`, `source: "live"`, `harness: "opencode"` receipt to `~/.vcc-brain/state/context-log/<sessionID>.log` per finished primary step. Refresh-only paths (`registerStepTracking` when context management is off), `dispatchEvent` called directly, and failed steps never emit. The baseline is hook-observed, before host post-hook normalization: OpenCode 2.7+ can rewrite the final request after the `context` hook with in-place tool updates (when the model declares tool-update support and the request tracks stored message sequences) and full Code Mode system-line replacement (when `execute` is offered and Code Mode applies to the model), so hook-observed `toolsSignature`, `systemChanged`, and prefix estimates can differ from the final request on configurations where those features are active. 2.7.0 release builds default both flags off (local/dev builds default them on); post-2.7.0 dev enables tool updates wherever the model supports them and makes Code Mode default-on with a release model allowlist (all models in local/dev builds). Telemetry only: trim, compaction, preamble injection, and payload bounds do not read this baseline. Baseline comparisons (`sameModel`, `systemChanged`, `toolsChanged`, `prefixCommonTokensEst`, `msSincePrevStep`) use Core `createCacheBaseline`/`compareCacheBaselines` against the previous successfully recorded step; durable `seq` monotonic dedup guards event-stream replays. `cache-step` emission runs after `dispatchEvent`, never mutates trigger/estimator/compaction state, is ignored by `ensureSessionHydrated`, and reports receipt write failures once per session on a dedicated `"cache-step"` failure kind without consuming trim/compact/refusal failure notices.

Backstop compaction on OpenCode (no external compaction engine detected) is prompt-shaped host summarization only: Brain never compiles a local checkpoint or overrides `event.result` (`compaction-compiler.ts` and `compaction-snapshot.ts` are removed). When Brain owns compaction, its compaction hook consumes a staged task anchor once into `~/.vcc-brain/state/context-anchor/<sessionID>.json` and pushes `buildCompactionPrompt` (`<compaction-instructions>` naming Brain paths and `DEFAULT_RECOVERY_RULE` for `vcc-brain-read_omitted` omission handles, plus the `<task-anchor>` view when present) onto `event.system`; the host summarizer writes the summary. Each backstop compaction writes one `CompactReceipt` with `engine: "shaped"` and `summaryTokens: null` (`summarized` per the non-manual/`manual` rule above) and keeps `preambleRefreshPending` handling unchanged. Brain never writes `context-snapshot` files and never registers `vcc-brain-recall` or `vcc-brain-search` tools on OpenCode in any mode (`CompactionHookDeps.redactPolicy` is retained with a real consumer: `anchorView` free text is scrubbed via `scrubToolContent` before `buildCompactionPrompt`, returning the fixed refusal inside the prompt on detector failure — matching preamble anchor-resume scrubbing, while the deleted compiler's `resolveVccCompilerConfig` scrubbing is gone). Same-session recovery of Brain-trimmed payloads uses `vcc-brain-read_omitted`; per-session checkpoint recall belongs to `opencode-vcc-compaction` when installed.

Omission mappings under `~/.vcc-brain/state/omitted/<sessionID>/index.jsonl` are append-only: once a trim key maps to a `contentID`, re-trimming it emits the byte-identical notice without rewriting payload files, even after its payload file is pruned. Pruning unlinks payload files only (leaving tombstone index rows so content IDs and `nextId` never recycle) and never touches receipts. Default per-session retention is `B-1`: 30 days, 32 MiB, and 2,000 live payloads (bytes primary governor, count an inode guard), enforced by a count-only sweep on stores with work plus a throttled full sweep once per session per 5 minutes on store (`contextManagement` keys `omissionRetentionDays` default `30`, `omissionMaxBytes` default `33554432`, `omissionMaxPayloads` default `2000` — explicit `null` disables a dimension, `omissionRetentionDays` accepts a positive number, `omissionMaxBytes` and `omissionMaxPayloads` require positive integers, `0` is rejected in config; `toRetentionPolicy` maps to core `RetentionPolicy`). Because OpenCode's store root is shared across sessions, a throttled cross-session sweep also runs at most once per 24 hours on store: it unlinks payload files only in sessions whose inactivity (time since the newest payload or `index.jsonl` modification time, which advances on new omission stores rather than re-trims) exceeds `omissionRetentionDays` (skipped when `null`) and enforces a 512 MiB global payload byte ceiling oldest-mtime first, never touching `index.jsonl`, excluded sessions' payloads (current session ID), or non-payload files. Trim receipts report `removed` and `omissions` from `batch.measure` over all replaced parts on that request (not fresh-only), with `tokens` as pre-trim estimate. `vcc-brain-prune` defaults omitted arguments to the configured policy (`PruneToolDeps.retentionPolicy`) while explicit arguments override (`maxAgeDays: 0` still clears all). `vcc-brain-read_omitted` distinguishes a recorded-but-pruned ID (`prunedOmissionMessage` via `hasOmissionMapping` on the miss path) from a never-stored ID (`missingOmissionMessage`), both scrubbed through `redact`. Both locations live under `~/.vcc-brain/state/`, operational state outside the Brain partitions that is safe to delete when a session is done with (deleting `index.jsonl` is unnecessary for cleanup).

A host-reported failed compaction (`session.compaction.failed`) arms a per-session backoff: new requests are suppressed for ten minutes, then only real growth past the failure-point estimate re-arms. A compaction attempt running (or `session.compaction.ended`) clears the backoff. The backoff is persisted to `~/.vcc-brain/state/context-failure-backoff/<sessionID>.json` on the shared session-slot mechanics (same atomic-write, torn-reads-as-absent contract as the task anchor), so a restart mid-cooldown does not re-request and rejoin the host's retry loop; the session hydrates it from disk on first touch when memory holds none, with live state winning ties. Requests are also single-flight: a second admission while one request is outstanding with an unknown outcome is skipped. The shared runtime lives on `globalThis` so a host bundle re-import on config change keeps dedup state instead of refiring. None of this stops a host-side retry loop already in progress — that needs the server stopped and the stuck inbox row deleted — it only stops our plugin from feeding it.

### One Shaping Provider Per Session

Per-session checkpoint recall on OpenCode belongs to `opencode-vcc-compaction` (`vcc_recall` / `vcc_search`), not Brain. Plugin entries with `state.status === "failed"` are skipped (their hooks and tools never loaded, so they cannot own compaction). When an external compaction engine is detected — by exact `plugin.id` `"opencode-vcc-compaction"`, exact package `source.target` `"opencode-vcc-compaction"` (with optional `@version` suffix), or exact tool names in `EXTERNAL_RECALL_TOOL_NAMES` (`vcc-recall`, `vcc-search`, `vcc_recall`, `vcc_search`) — Brain stands down compaction-hook prompt shaping and pressure scheduling: its `compaction` hook gates on `isActive` (`isCurrent() && !standDown.stoodDown`), `vcc-brain-anchor` is not registered at cold start (and is removed on deferred stand-down via `SHAPING_TOOL_NAMES = ["vcc-brain-anchor"]`), and ratio/hard-cap compaction requests are dropped by `forwardCompactionRequest` (`shapingActive || cause === "task-complete"`). `source.path` / local directory names are never inspected for detection (`opencode-vcc-port` is only a developer machine's local folder name and is never a supported identifier). TRIM, `compactOnComplete` (`task-complete`) requests, `vcc-brain-read_omitted`, `vcc-brain-prune`, and cross-session recall (`vcc-brain-search-sessions`, `vcc-brain-recall-session`) stay on: trimming and omission recovery are engine-neutral, and `compactOnComplete` forwards to `session.compact` (which runs as a host `manual` compaction shaped by VCC when VCC owns compaction). Setup-time detection flips the stand-down cell with a warning toast, and a deferred one-shot re-check on first session activity catches engines that load after us — removing `SHAPING_TOOL_NAMES` via `tool.transform` and showing a warning toast. Preamble injection, preamble refresh, and brain updates stay on: they are Brain behavior, not compaction. Detection alone governs ownership (contract: `reference/coexistence.md`); there is no mode key — a stale `mode` key in a config is an unknown key and is ignored.

Pre-removal `[vcc-compaction ...]` OpenCode checkpoints already in old session histories remain readable as ordinary summary text, but Brain provides no ordinal (`(seq N)`) checkpoint recall tools on OpenCode; restoring foreign checkpoints belongs to the owning engine (`vcc_recall` / `vcc_search` from `opencode-vcc-compaction`). Legacy `~/.vcc-brain/state/context-snapshot/` files are never read and can be deleted. Cross-session recall tools are engine-independent and stay registered regardless.

### Task Anchor

Deterministic orientation state across compaction (contract: `specs/compaction-anchor.md`). The agent stages plan paths and checklist position with the `vcc-brain-anchor` tool (`stage`/`clear`); the compaction hook consumes the staged entry once into `~/.vcc-brain/state/context-anchor/<sessionID>.json` (atomic write, retained on write failure for retry at the next compaction) and passes the rendered `<task-anchor>` view into the compaction prompt (`<compaction-instructions>`). Preamble load appends a `## Task Anchor` section naming the plan files when a record exists for the session; the hook evicts the per-session preamble cache entry on write so the section appears even with refresh disabled. The tool registers only while not stood down (`SHAPING_TOOL_NAMES` is `["vcc-brain-anchor"]`) and is removed on deferred stand-down; its consume path lives in our compaction hook, so anchor consumption also stands down in coexistence (do not stage `vcc-brain-anchor` when `opencode-vcc-compaction` owns compaction). Clearing on task completion is the producer's duty: a valid-looking anchor for finished work is poison.

## Preamble Refresh

Opt-in mid-session preamble re-render when the Brain changes on disk. Disabled by default and independent from context management: preamble rendering is Brain behavior, not context reduction. Its own switch lives under `vcc-brain.preambleRefresh`:

```jsonc
{
  "vcc-brain": {
    "preambleRefresh": {
      "enabled": true
    }
  }
}
```

A fingerprint move (per-partition instructions, catalogs, and index files) re-renders from current disk state only when the provider's prompt cache is cold — rewriting the request prefix invalidates the cache, so a hot-cache refresh burns tokens for nothing. A moved fingerprint with a hot cache waits for the next cold request. The first request after a compaction refreshes unconditionally: compaction already flushed the cache. Trim never touches injected system parts, and a refresh never triggers trim or compaction evaluation by itself. Every refresh appends one JSON line to the session context log; re-render failures keep the old preamble and surface through the existing error channel.

## Brain Updates

Opt-in nudge to record durable knowledge, never an automatic Brain writer. Disabled by default with its own switch under `vcc-brain.brainUpdates`:

```jsonc
{
  "vcc-brain": {
    "brainUpdates": {
      "enabled": true,
      "toolCallThreshold": 25
    }
  }
}
```

The adapter counts distinct completed tool calls since the last Brain fingerprint move — error results count, pending or unpaired calls and VCC Brain's own helper calls do not — and appends one static reminder on the first request crossing `toolCallThreshold` (a positive integer, 25 by default). The reminder names no content and requires no edit: when nothing durable emerged, the agent makes none. A Brain change resets the baseline without reminding, and later crossings stay quiet until the Brain moves again. The feature stays inert when disabled, Brainless, stale, or when the fingerprint cannot be read.

## Cross-Session Recall

The adapter registers `vcc-brain-search-sessions` (keyword search over OTHER sessions, scoped to the setup-time project directory plus mutual peers) and `vcc-brain-recall-session` (restore one indexed session's turns by stored id like `dsh:<uuid>` or `opencode:ses_...`, optional single turn by seq). Same-session recovery of Brain-trimmed tool payloads uses `vcc-brain-read_omitted` (and checkpoint recall belongs to `opencode-vcc-compaction` when installed); the cross-session pair never reads the live session.

Both tools are thin: all sqlite FTS5 work lives in the helper (`recall-cross index|query|recall|forget` under `~/.vcc-brain/state/recall-index/`, 0700 dir / 0600 file, 30-day retention plus explicit `forget`). Each tool shells `vcc-brain-helper` with a 60s timeout (SIGTERM on timeout or abort, escalating to SIGKILL after a 3s grace period) and forwards `toolContext.signal` to cancel the child, validates keywords, harness, sessionId, and seq without spawning, and degrades to plain text when the helper is missing. Query and recall stay read-only over already-indexed turns (no inline sync of any harness). Their CLI wrappers transparently kick background indexing (stale-while-revalidate): when no live indexer holds `index.lock` and `index.stamp` is older than 30s, the helper spawns a detached, `stdio: "ignore"`, `unref()`'d `recall-cross index` child without awaiting it. `recall-cross index` holds a PID single-flight lock (`index.lock`, dead-PID or >30-min locks atomically reclaimed), exits 0 immediately if another live indexer is running, and touches the stamp on start and completion. Users are never told to run `recall-cross index`: unbuilt or cold OpenCode indexes return exit 0 with a brief "indexing/building in the background; try again shortly" message, and empty results are plain. OpenCode orphan sweeping runs per cleanly synced source DB (matched by full `source_file`): rows from missing/unreadable/failed DBs are preserved while healthy DBs still sweep even when optional `opencode-local.db` is absent (`PRAGMA data_version` is never used); per-DB mid-sync failures are caught and skipped without aborting Pi sync.

## Runtime Redaction

Every model-bound Brain reply scrubs through the resolved `redact` policy (`vcc-brain.redact` in `opencode.json`, merged over by top-level `redact` in the project file; default on, `llm` preset): preamble (memory, catalogs, and anchor resume section), guidance fragments, refresh/brain-update renders, `vcc-brain-read_omitted` restored payloads and pruned/missing error replies after input validation, and both cross-session tools (double-scrub over the Helper's source-side excerpt masking). Brain no longer compiles compaction checkpoints on OpenCode, so per-entry compiler body scrubbing (`resolveVccCompilerConfig`) is removed; prompt shaping scrubs the staged `<task-anchor>` free-text view via `scrubToolContent(anchorView, deps.redactPolicy)` before adding `<compaction-instructions>` (Brain paths, static recovery rule, scrubbed `<task-anchor>`) to `event.system`, and the host model writes the summary. Cross-session tool descriptions explicitly state they never read or restore the current conversation and point same-session omission recovery to `vcc-brain-read_omitted` (never to nonexistent `vcc-brain-recall`/`vcc-brain-search` names). Tool descriptions disclose masking. The resolved policy hash joins the preamble cache key and the refresh fingerprint; `fingerprintPreamble` requires the policy argument so refresh can never compare renders masked under a policy it did not hash. See [`privacy-redaction.md`](../privacy-redaction.md) for the full contract.

## Per-Project Override

A session project may override the `opencode.json` config with an optional `<project>/.vcc-brain/config.json`, using the same block and key names without the `vcc-brain` wrapper. Present fields merge over the parsed `opencode.json` values; absent file or blocks inherit them. Precedence, lowest first: defaults, global `opencode.json`, project `opencode.json`, `.vcc-brain/config.json`. Unparsable content or a non-object root warns with an error toast and keeps everything; an invalid block warns and keeps that block while valid siblings still merge; absent or unreadable files fall back silently. Resolution is setup-time (one setup per project directory), unlike the DSH adapter's per-session resolution — DSH hosts many sessions with different cwds in one process, opencode does not.

The same file declares cross-session recall peers: a top-level `peers` list of project directory paths (e.g. `"peers": ["/home/jerome/checkouts/other"]`). The recall tools pass the setup-time project directory to the helper, which counts a peer only when that peer's own config lists this project back (both sides canonicalized) — mutual or nothing, resolved per query with no cache. Absent files, bad JSON, and non-array `peers` fall back silently to no peers (fail-closed: fewer peers only narrows scope). Explicit CLI `--peer` flags union in as-is; the tools never pass them.

## Differences From Reference

Pathway selections: bundled-core resolution, transform injection as an appended system text part, slash commands, status UI, and harness-native updates. All are accepted reference pathways. Tool-time Helper subprocess for cross-session recall extends the accepted Helper-subprocess pathway from preamble rendering to recall tools: the adapter bundle cannot carry `node:sqlite`, so the recall tools shell `vcc-brain-helper recall-cross ...` as their own implementation. The command-handoff rule still holds: `/vcc-brain:*` commands only instruct the agent, never execute Helper for it. The appended system part versus a prepended synthetic user message is a documented placement choice within the transform pathway.

## Harness Notes

1. Command handoff: V2's plugin command definition has only `execute`, so the adapter admits the instruction prompt through `session.prompt` without running Helper itself.
2. Client/server ownership: V2 may run remotely, so the server reads memory and exposes status plus toast events through typed RPC while the TUI renders client-local UI. RPC events are ephemeral when no TUI is connected.
3. Readiness lifecycle: the package TUI loads only after the server plugin is active. `Connecting` means the TUI is verifying RPC connectivity; a server setup failure prevents this package TUI from loading.
4. Local development: V2 has no package-identity dedupe and no per-source disabling — `-<plugin-id>` disables every source with that ID, and re-adding the same ID re-enables both sources, failing the second as a duplicate. `bun run install:opencode` builds and links Helper, builds the distinct dev ID (`VCC_BRAIN_PLUGIN_ID=jwitmann.vcc-brain-dev`, via `build:opencode-v2:dev`), and registers its absolute `dist` directory in global server config after disabling the canonical ID. Existing settings, JSONC comments, and package registrations are preserved; repeated installation is idempotent. `OPENCODE_CONFIG_DIR` overrides the XDG/default config directory. There is no separate preview script. The published build retains the canonical ID, and the supervisor reports duplicate active IDs as plugin failures without dropping the whole generation.
5. V2 uses `Plugin.define({ id, setup })`, receives `sessionID` directly on the context event, and uses the `home.footer` and `sidebar.content` slots. Stable V2 uses `@opencode/plugin` and requires the corresponding plugin API at runtime.
6. Command registration snapshots registered commands before adding its transform and skips matching names. Later definitions replace earlier ones, so user configuration remains authoritative.

## Verification Gaps

- Integration-test actual V2 loading, slash-command conversation behavior, tool continuation and compaction injection, subagent injection, reconnect status, and installation against a runnable stable harness.
- Add focused integration tests for actual Helper-unavailable commands and unexpected preamble rendering.
