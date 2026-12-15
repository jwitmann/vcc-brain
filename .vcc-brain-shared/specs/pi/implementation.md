# Pi Adapter Implementation

Last Updated: December 15, 2026

How `@jwitmann/vcc-brain-pi` binds the general adapter contract with first-class Pi support. Command meaning and setup workflows stay in [`commands.md`](../commands.md) and [`../reference/implementation.md`](../reference/implementation.md). Behavioral deviations are recorded against the reference implementation, not other bindings.

## Package

Published as the npm pi-package `@jwitmann/vcc-brain-pi`. Its package manifest loads `dist/index.js`; the bundle includes `@jwitmann/vcc-brain-core` and leaves Pi's five runtime packages as `"*"` peers.

Install and repair with:

```text
vcc-brain-helper install pi
```

Helper invokes `pi install npm:@jwitmann/vcc-brain-pi`. The unversioned source participates in Pi's native package update flow. `install pi --with-vcc` additionally installs `npm:pi-tuck`; `--without-vcc` installs the brain package with no engine reminder. Local development registers the package root, either persistently as a local package source or per run with `-e packages/pi`; never register the npm package and local path together.

## Feature Scope (Tier 1)

Pi is a Tier 1 adapter: memory injection, setup commands, footer status, native updates, plus full context management (trim), compaction shaping and observation, per-session recall and search tools, cross-session recall, brain updates, and preamble refresh. Provided surfaces:

- Immutable core-rendered preamble injection on every outgoing model call
- Canonical all-or-nothing load diagnostic and visible recovery cue
- Main-agent and independently launched subagent preamble injection
- `/vcc-brain:user-init`, `/vcc-brain:project-init`, and `/vcc-brain:index`
- Instruction-based command handoff and agent-driven repair workflow
- Harness status UI with local-build or package-version identity
- Helper-managed installation and harness-native package updates
- Outputs-only trim with omission store and `read_omitted` recovery
- Threshold triggers with shaped self-requested compactions
- Compaction override plus vcc/unknown-engine receipts
- Per-session recall with `vcc-brain-recall` and `vcc-brain-search` tools (session record plus checkpoint mappings, no snapshot rewrite)
- Cross-session recall via `vcc-brain-search-sessions` and `vcc-brain-recall-session` (helper subprocess)
- Brain-update reminders and preamble refresh on the `context` event

## Preamble Injection

- One `context` handler prepends a synthetic user message to every outgoing model call. Pi clones context before handlers run, so the message is never persisted and automatically reapplies after retries, continuations, tool turns, and compaction.
- Rendering is lazy. One factory-local pending promise coalesces concurrent first calls, then the adapter caches the complete synthetic message including its timestamp so every call is byte-stable. Renders carry a lifecycle generation: `session_shutdown` bumps the runtime epoch, and continuations commit cached renders only when their captured generation is still current, so a slow render from a replaced session can never overwrite the replacement session's preamble.
- A rendered partition failure is successful canonical output: the diagnostic message is cached and injected, the footer becomes `· VCC Brain Unavailable`, and one recovery notification is shown when UI exists.
- An unexpected rendering failure is cached by the pending promise. Every affected context call invokes `ctx.abort()`, returns the unmodified messages, sets `· VCC Brain Error`, and shows one failure notification. No fallback preamble reaches the model.
- `session_shutdown` clears factory-local state. Session replacement and `/reload` create a fresh extension runtime and therefore a new immutable preamble.
- Pi's installed global package loads in main and child processes regardless of project trust. Reference subagents launch independent Pi processes and receive VCC Brain through that persistent registration.
- Agent-scoped policy comes from the settings-file `agents` block (shared core policy; fail-loud like the sibling blocks, no project-file merge — Pi reads settings only). Identity is class-based: headless `--no-session` runs and child sessions (session-header lineage) resolve `subagent`, everything else `main`, plus the `default` entry fallback. Opted-out agents skip the render-free prepend path but keep trim; guidance-only agents receive just their own tagged section. Guidance files resolve against the session project directory per event; failures notify once and drop the file. Absent block or no match means the permissive default.

## Commands

The extension registers all three VCC Brain command names directly. Each handler:

1. Waits for the active turn to become idle.
2. Sends the agent instructions through `pi.sendUserMessage(prompt, { expandPromptTemplates: false })` to check Helper's version, upgrade when outdated, run the requested workflow operation, and handle failures directly.

The agent receives Helper results as tool output rather than framed command output.

## Status UI

When UI exists, `session_start` sets the `__operator` footer slot to ANSI-magenta `· VCC Brain Active (Local Build)` or `· VCC Brain Active (vX.Y.Z)`. Load diagnostics use error-colored `· VCC Brain Unavailable`; unexpected render failures use error-colored `· VCC Brain Error`. `session_shutdown` clears the slot.

Pi does not expose native package-update results through `ExtensionAPI`, so the footer does not duplicate Pi's update check.

## Native Updates

Pi checks mutable package sources asynchronously at interactive startup and displays its native update notification when a package update exists. VCC Brain does not perform a package registry check or mutate Pi's shared package store. Users apply updates with `pi update --extensions`; local and version-pinned package sources remain under Pi's rules.

## Context Management

Config lives in the Pi settings file inside the effective agent directory (`piAgentDir`: `PI_CODING_AGENT_DIR` override with `~/` expansion, else `~/.pi/agent`, read per call — the host sets the variable before extensions load and forbids load-time caching); `"vcc-brain": { "contextManagement": ..., "brainUpdates": ..., "preambleRefresh": ... }`. Only a missing file (ENOENT) or absent block means the disabled default: EACCES/EIO/EISDIR and other read failures throw fail-loud, as do wrong-typed values (notify plus skip), never silently falling back. One settings read per `context` event is shared by trim and refresh/reminders through a per-event memoized loader (`memoPiSettingsBlock`; trigger and compaction events read once each on their own events). All per-session state (Brain availability, trigger dedup, refresh state, verbatim attribution, write serialization, receipt hydration, compaction-failure backoff) lives in one generation-aware session runtime (`session-runtime.ts`); shutdown releases exactly that session's state and invalidates its in-flight work. Every context-management surface additionally fails closed unless the canonical preamble render for that session was both loaded and initialized, recording one `brain-unavailable` refusal receipt per session. A warm cache does not exempt a session: when any Brain root present at render time disappears, the cache drops and the same event re-renders fresh, and a failed refresh fingerprint marks the Brain unavailable. Sources: `context-config.ts`, `brain-config.ts`, `context-handler.ts`, `session-runtime.ts`, `index.ts`.

- Trim runs on the `context` event, only under threshold pressure (host-reported usage over the ratio or hard cap; unknown usage skips), and is outputs-only: only completed non-error `toolResult` messages with non-empty text outside the trailing keep window are candidates. Tool-call inputs, user messages, and error results are never touched. Elided payloads persist in the omission store at `<sessionDir>/vcc-brain/omitted` (core `storeOmissions`, content-ID notices) and come back through the `read_omitted` recovery tool. Trim receipts carry the pre-trim context estimate in `tokens` (hydration replays it as the fired marker) and the reduction in `removed`. Trim writes serialize per session through the runtime write queue (one shared omission ID allocator). Sources: `context-trim.ts`, `context-handler.ts`.
- Threshold triggers evaluate host-reported usage (`getContextUsage`) through core `evaluateTrigger`: `turn_end` feeds the `request` event, `agent_end` feeds `task-complete` (gated by `compactOnComplete` plus floor in core). A firing trigger self-requests `ctx.compact()` with `CompactOptions.customInstructions` carrying the Brain-referencing shaped prompt — this is where Pi shaping lands, because `session_before_compact` offers no shaping return. Every firing trigger carries the shaped prompt. Dedup is per session (core `TriggerState`), hydrated from the receipt log on first touch so continued sessions never refire satisfied triggers, and resets on session shutdown. A host-reported compaction failure arms a persisted cooldown backoff (cleared by the next successful compact); requests stay suppressed until the cooldown lapses or real growth returns. A synchronous dispatch failure records no fired marker, so the next event retries. Source: `triggers.ts`.
- Compaction override plus receipts: `session_before_compact` compiles the preparation (summarized range plus split-turn prefix, prior summary re-entry) and returns the verbatim `compaction` override when the framed checkpoint is strictly smaller than the estimated discarded range it replaces (summarized messages plus split-turn prefix plus re-entered previous summary, text-token estimate, media counting zero so the estimate stays a lower bound) — never compared against whole-context `tokensBefore`, which the kept tail can inflate past a growing checkpoint. Abstains to the host shaped summary otherwise. Every fired override persists a checkpoint mapping (`<sessionDir>/vcc-brain/checkpoint-maps/`, seq→source-entry plus the previous-summary marker, reference-checked against the preparation so a diverged projection installs nothing). `session_compact` receipts attribute engine `vcc` only on summary equality with the override, `unknown` for everything else. pi-tuck deferral (`pi-tuck.json` in the effective agent directory means holster the override) and never-cancel keep the seam collision-free. When context management is disabled the adapter stays fully silent. Source: `compaction-shaping.ts`, `compaction-compiler.ts`.
- Per-session recall: Pi's append-only session entries are the canonical original content; the adapter persists only checkpoint-pointer mappings, never rewritten snapshots (a rewritten snapshot renumbers history on every cut and invalidates checkpoint pointers). The `vcc-brain-recall` (`seq`, `result`, `checkpoint` references) and `vcc-brain-search` (pattern plus budget rendering) tools resolve against a space built from the live branch plus persisted mappings (`buildPiRecallSpace`): mapped seqs read exact originals via `getEntry`, the live tail continues after the mapped cut, and every landed checkpoint text stays addressable by ordinal straight off the branch — checkpoint texts never enter the seq space, so no content is addressable twice. Seq 1 of a stacked checkpoint names the previous checkpoint (stored as a source-entry pointer, never an ordinal chain, so foreign first cuts map exactly like own ones) and renders as stripped plain text, never a checkpoint node. Unresolvable mapped seqs stay gaps and report missing instead of shifting neighbors; a branch carrying a VCC-framed checkpoint with no covering mapping refuses seq/search outright instead of returning plausible-but-wrong content. Context edits are not applied at resolve time (documented limitation, same as the snapshot model it replaces): recall renders the entry as stored. Seqs follow the compiler rule (`toPiCompilerNode`, dense 1-based, skips consume none), so space `(seq N)` and checkpoint `(seq N)` name the same message by construction. Sources: `recall-snapshot.ts`, `checkpoint-map.ts`, `compaction-compiler.ts`.
- Preamble refresh and brain-update reminders evaluate per `context` event after trim, mirroring the opencode-v2 preamble hook order (refresh, then the nudge). Deviations: no generation counter exists on this host so config gates are the only staleness protection; the host exposes no prompt-cache report so the cold-cache gate always passes while the estimate floor still applies. A compaction landing arms a one-shot refresh bypass (`markPiRefreshPending`) because the cache flushed by construction. Refresh returns both the request content and a reminder-free cacheable base: only the base enters the stable cached preamble, so a one-shot reminder can never become permanent (refresh re-baselines the reminder era, so the two never co-fire with a reminder anyway). Sources: `refresh.ts`, `brain-config.ts`, `index.ts`.

## Cross-Session Recall

Thin helper-subprocess tools mirroring `packages/opencode-v2/src/tool.ts`: `vcc-brain-search-sessions` and `vcc-brain-recall-session` validate input, invoke `vcc-brain-helper recall-cross query|recall` via `execFile` (overridable with `VCC_BRAIN_HELPER_BIN`), and return stdout. Nonzero helper exits surface as failures (`Helper failed (exit N): …`), never as clean partial answers; the tool abort signal forwards to the child process; helper output is bounded at 4 MiB with an explicit truncation diagnostic instead of the platform default buffer crash. Unspecified recall pulls return the first 200 turns with a range/total/continuation footer (`range M-N of T, next fromSeq=K`); explicit `--from-seq`/`--to-seq` ranges (Pi tool `fromSeq`/`toSeq` strings) are supported, while single-turn `--seq` output stays exact and unspecified pulls carry no lower bound (OpenCode seqs are 0-based). All sqlite and session-store access lives in the Helper CLI; the CLI wrappers probe for the index before any setup runs, so a fresh machine gets the clean "run recall-cross index first" error without creating a database. Harness selection scopes synchronization as well as filtering: Pi-scoped query/recall runs no DSH or OpenCode sync. The Helper Pi ingester (`packages/helper/src/commands/recall-cross/pi.ts`) reads `<agent-dir>/sessions/<slug>/*.jsonl` (system entries skipped, recall-tool self-pollution guarded, ordinal seqs) under path-derived `pi:` source keys; sync reads each file once (hash and parse from the same buffer), skips untouched files through a stored mtime/size gate (documented make-style trust tradeoff), revalidates stat drift by content hash, and marks discovered paths present before ingestion so transient parse failures never delete indexed history. Source: `search-sessions.ts`.

## Runtime Redaction

Every model-bound reply scrubs through the resolved `redact` policy (`vcc-brain.redact` in the Pi settings file; default on, `llm` preset): preamble render (including guidance fragments), all same-session recall/search/restore tools, both cross-session tools (double-scrub over the Helper's source-side excerpt masking), and per entry the compiled compaction checkpoint bodies (`resolvePiCompilerConfig` requires the policy; compaction shaping loads it per compaction and a failing entry keeps its `(seq N)` pointer). Tools load the policy per call and fall back to the default-on policy on a broken block (over-scrub, never under-scrub). The resolved policy hash joins the single-slot preamble cache key and the refresh fingerprint. See [`privacy-redaction.md`](../privacy-redaction.md) for the full contract.

## Remaining Gaps

- Verbatim hookup: `session_before_compact` returns the compiler override (never cancels) and `session_compact` receipts attribute engine `vcc` only when the persisted summary equals the override. pi-tuck deferral keeps the seam collision-free: when `pi-tuck.json` sits next to the agent settings the override stays holstered and compactions flow through pi-tuck as `unknown`-engine receipts. The host merges concurrent hook results last-wins, so the equality check also guards against a clobbering handler.
- Checkpoint seq alignment: mappings are computed by the shared `toPiSourcedNodes` rule over the exact projection the host summarized (reference-checked message-for-message, split-turn prefix included in compiled order), so recall `(seq N)` and checkpoint `(seq N)` agree by construction across cuts, restarts, and multiple compactions. Cross-session search finds pre-cut content because the Helper Pi ingester indexes landed compaction summaries as `checkpoint` turns (file ordinals stay file-scoped by design). Open follow-up: the same summary indexing for the OpenCode and DSH stores, which need their own summary mapping.

## Differences From Reference

Pathway selections: bundled-core resolution (bundled into the package with Pi's runtime packages as `"*"` peers), transform injection as a prepended synthetic user message, slash commands, footer status UI, and harness-native updates through Pi's startup notification and `pi update --extensions`. All are accepted reference pathways.

Behavioral notes against the reference (not deviations from other bindings): trim is outputs-only (Pi `AgentMessage` shapes do not match core's `RequestMessage` part model, so planning is a thin Pi-side collector over the shared omission contracts rather than the turn-aware core planner) and gated on host-reported pressure instead of a local tokenizer estimate; trigger evaluation rides `turn_end`/`agent_end` plus host `getContextUsage` instead of request events plus a hand-rolled estimator; shaping rides self-requested `ctx.compact({ customInstructions })` instead of a hook return (always shaped); refresh has no generation counter and no cache report; cross-session recall shells to the Helper instead of reading the store in-process.

### External Compaction Engines (pi-tuck)

- pi-tuck (`pi install npm:pi-tuck`) owns the external-engine seam: with its `pi-tuck.json` beside the agent settings file, the override stays holstered and Pi compactions flow through pi-tuck as `unknown`-engine receipts. While holstered the adapter registers no competing compactor and never cancels; it keeps preamble injection, commands, trim, and cross-session recall. There is no mode key: pi-tuck detection above is the only ownership signal, and a stale `mode` key in a config is an unknown key and is ignored.

### Coexistence Probe (2026-11-30, pi-tuck 1.11.1 on Pi 1.7.0)

- Verified by source inspection against the installed `npm:pi-tuck@1.11.1` (`index.ts`, `src/compaction.ts`, `src/footer.ts`): pi-tuck registers commands `tuck`/`tuck-incident` and request-lifecycle events (`before_provider_request`, `agent_start`, `agent_settled`, `message_start`, `message_end`, `model_select`, `session_compact`). It registers no `context` handler, so there is no prepend-ordering hazard with the adapter's synthetic user message.
- pi-tuck's `hostMessages` option exists precisely for hosts that inject via the `context` hook, but it is a code option with no settings-file equivalent, so the default install undercounts the request by the preamble size. Cuts still trigger; the trigger point is marginally late by a small constant. No adapter change needed.
- Footer: pi-tuck replaces Pi's footer render but threads the `statuses` map through, so the adapter's `__operator` status slot keeps rendering. No slot collision.
- Both packages installed together (`npm:pi-tuck` plus the local `packages/pi` root) with no registration conflict; `session_shutdown` is the one shared event and each extension clears only its own state.
- Guarded by `packages/pi/test/namespaces.test.ts`: the adapter registers exactly `context`/`session_start`/`session_shutdown` plus the three `vcc-brain:*` commands, and claims none of pi-tuck's command or compaction-event namespaces.
- Static chain proof (2026-11-30, no live provider needed): SAFE, no adapter change. Cut application rewrites saved history only — pi-tuck plans from `sessionManager.buildSessionProjection().messages` (`compaction.ts:639-674`) and persists one `compaction` entry (`session-manager.js:905-915`); the projection filter (`session-manager.js:198-220`) skips pre-cut entries. The preamble never enters saved history: the `context` handler returns a per-request override (`runner.js:1020-1054` clones, merges, returns, never writes back), so the cut summarizer never sees it and the session-cached preamble cannot go stale or duplicate. The hook re-runs per request (`sdk.js:277-282`, `agent-session.js:493-512,593-601`), so prepend re-applies after retries, continuations, and cuts as `[preamble, compactionSummary, …kept tail]`. No ordering hazard: `context` runs before `before_provider_request` (`runner.js:1016-1020,1083-`, `sdk.js:224-230`), and pi-tuck's payload hook only rewrites its own synthetic `ACT_NOW` follow-up (`compaction.ts:373-380`). Known by-design staleness, unrelated to cuts: mid-session brain-file edits are not re-read until the next session.
- Status is pairing only: static coexistence is probed above and guarded by test; no dependency exists, no recall integration is built, and the live-provider verification needs a runner with Pi installed and a logged-in provider.

## Pi Harness Notes

- Pi renames colliding extension commands with numeric suffixes such as `:1`. VCC Brain registers its exact command names and leaves collision handling to the harness.
- Reference subagents are independent Pi child processes. Persistent global package-root or npm registration is inherited; temporary parent `-e` registration is not.
- Global package extensions load regardless of project trust. Project-local resources remain subject to Pi's trust rules.

## Verification

- Pi unit coverage verifies pending-render coalescing, stable synthetic messages, canonical diagnostics, fatal aborts, session reset, stale-render rejection across session replacement, Brain-gated trim/triggers/compaction/refresh with exactly-once refusal receipts, per-session write serialization, footer lifecycle, all three instruction-based commands, duplicate-name behavior, outputs-only trim with omission recovery, threshold triggers with always-shaped self-requested compaction, hydration plus failure-backoff gating, verbatim override with vcc/unknown-engine receipts and pi-tuck deferral, checkpoint mappings with stable post-cut recall, per-session recall and search tools, brain-update and refresh config, preamble refresh with the compaction bypass, pi-tuck namespace guards, and cross-session recall tools.
- Helper integration coverage verifies construction of `pi install npm:@jwitmann/vcc-brain-pi` through a live child process, plus Pi JSONL session ingest (user, assistant-text, and tool-result turns with recall-tool self-pollution guard) behind the `recall-cross` index, query, forget, and `--harness pi` surfaces.
- The built npm package contains only `dist`, package metadata, and its README; `vcc-brain-core` is bundled with no runtime package import.
- Pi 0.84.2 loads both the package root and built entry. The integration mechanism and differences were also verified against Pi 0.85.1 source.
- Release validation should repeat model-boundary faux-provider coverage for retries, compaction, session replacement, `/reload`, and independently spawned subagents, plus isolated installation after the npm version exists.
