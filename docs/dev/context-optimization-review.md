# Context-Optimization Plan Review

Date: 2026-12-23
Status: Review complete. No product code or shared specifications were changed by this review. The fixes-first replacement plan is `docs/dev/context-optimization-plan.md`.
Scope: External proposal `~/opencode-vcc-port/docs/research/vcc-brain-context-optimization-plan.md` (`WB-1` to `WB-6`, dispatch items `Brain-A` to `Brain-F`), its coupling to `~/opencode-vcc-port/docs/research/vcc-compaction-context-optimization-plan.md` (`VCC-4`), reviewed against this repository at commit `e4bc6f7` and the OpenCode host source checkout at `~/opencode` (`556b6e0a61`).

### Executive verdict

The original plan's ownership split, safety non-goals, and default-off posture are sound. Its central economic bet — cache-cost gating of trim (`WB-1` + `WB-2`), unified pressure scheduling (`WB-3`), transient mid-history frames (`WB-5`), and Pi cache-cost parity (`Brain-E`) — is built on several factual misunderstandings about current VCC Brain code and current OpenCode host behavior.

Those misunderstandings are not abstract design disagreements. Checking the plan against the code uncovered live bugs in this repository today that break the exact properties the plan assumes:

- OpenCode trim above 200 omitted payloads rotates content IDs at the front of the omitted prefix on every request, continuously invalidating the prompt cache instead of preserving it.
- OpenCode's local context estimator anchors provider totals measured on trimmed outbound requests onto untrimmed durable history positions, undercounting pre-trim request size (measured 11,192 versus 60,132 local tokens in a direct reproduction) and miscalculating post-trim compaction decisions.
- OpenCode's per-turn snapshot overwrite destroys pre-compaction originals and renumbers `(seq N)` pointers on the first request after a compaction, so `vcc-brain-recall` can silently return the wrong message for a `(seq N)` pointer emitted by a landed `vcc` checkpoint.

Fixing these defects delivers more context reliability and more real cache stability than any policy in the original plan. Sequencing fixes first (Phases 1–3 in the replacement plan), then passive log-only telemetry (`Phase 4`), then offline evidence before any cache-cost policy (`Phase 5`), is the recommended direction.

### Review method and evidence boundary

This review used static source inspection of `packages/core`, `packages/opencode-v2`, `packages/pi`, shared specifications under `.vcc-brain-shared/specs/`, `docs/dev/decisions.md`, and OpenCode host source under `~/opencode/packages/{core,schema,plugin}/src/`.

Three throwaway scripts (run with `bun` against this repository's actual functions, no mocks of the units under test) verified the omission-store churn, post-trim estimation error, and snapshot pointer corruption. Their exact inputs and results are stated below so they can be turned directly into failing unit tests. No live provider calls, no live threshold-filling sessions, and no TUI sessions were run. External paths `~/opencode` and `~/opencode-vcc-port` refer to sibling checkouts on the reviewing machine.

### What makes sense in the original plan

- Ownership split: pure deterministic policy logic in `packages/core`, host wiring in adapters, no local gateway or proxy, no changes to DeepSeek's frozen request contract, and no trim or shaping additions for memory-only Tier 2 adapters.
- Default-off opt-in configuration for new policy behavior rather than silently changing defaults for existing sessions.
- Coexistence holster instincts in the non-goals: no duplicate compaction stack or second recall surface while a foreign engine owns shaping, and no changes to VCC's checkpoint marker or package identity.
- Keeping safety exclusions intact: outputs-only trim, never trimming tool-call inputs, never touching user messages, pending/running/errored calls, or the injected preamble (`docs/dev/decisions.md` "Pairs, never parts" and "Tool-call inputs are never trimmed").
- Measure-first instinct behind `WB-4` and the explicit prohibition on unapproved live threshold-filling sessions in `WB-6`.

### Live defects found in current code

These defects exist at commit `e4bc6f7` independently of whether any item of the external plan is adopted.

#### Defect 1: Automatic omission pruning creates an endless ID-rotation conveyor belt

Code path:

- `packages/opencode-v2/src/context.ts` (`trimRequest`, lines 175–207) calls `storeOmissions` on every over-threshold request and then, when `stored.value.ids.size > DEFAULT_RETENTION.maxPayloads`, calls `pruneOmissions` with `{ maxAgeMs: null, maxPayloads: 200, maxBytes: null }` (lines 185–196). Pi mirrors this shape in `packages/pi/src/context-handler.ts`.
- `packages/core/src/context/store.ts` `storeOmissions` (line 48) maps `key` (`<callID>:output`) to `contentID` only through rows currently present in `index.jsonl` (`known` map, lines 69–75; `nextId` recomputed from surviving rows' maximum suffix, line 79 and lines 354–365). `pruneOmissions` (line 198) unlinks payload files (line 276) and rewrites `index.jsonl` with only the surviving rows (lines 282–287).
- Because OpenCode's `context` hook receives untrimmed durable `event.messages` on every request, all previously eligible tool outputs remain eligible in `batch.requests` on every turn.

Reproduction with the real `storeOmissions` and `pruneOmissions` over 205 stable keys, repeating the exact `context.ts` sequence once per simulated request:

- Turn 1 stores 205 keys and prunes back to 200 index rows.
- Turn 2: 5 of 205 notice content IDs change relative to turn 1.
- Turn 3: 5 of 205 notice content IDs change relative to turn 2.
- Turn 4: 5 of 205 notice content IDs change relative to turn 3.

Mechanism: each turn `storeOmissions` re-creates the 5 pruned keys at the end of `index.jsonl` under fresh IDs (`omitted-201` through `omitted-205` on turn 2, and so on), and `pruneOmissions` unlinks the 5 oldest surviving keys — which are next in FIFO order from the front of the surviving list. Every request writes 5 new payload files, unlinks 5 payload files, appends to `index.jsonl`, and rewrites `index.jsonl`.

Consequences:

- Once a session has more than 200 eligible keys, notice strings near the front of the omitted prefix change on every request (`Content ID: omitted-00X` becomes `omitted-2YY`). That invalidates the provider prompt cache from the first changed notice onward on every turn. This is the opposite of cache coalescing, and no trim defer gate can stop it because pruning runs inside trim bookkeeping regardless.
- Payload files for older notices are unlinked, so `vcc-brain-read_omitted` returns "No omitted content found" for notices already present in context and for notices that previously worked. Recovery promises are broken silently.
- Only the 200-payload count cap is ever enforced automatically. The 32 MiB and 30-day bounds in `DEFAULT_RETENTION` (`store.ts` lines 170–174) and documented in `.vcc-brain-shared/specs/opencode-v2/implementation.md:95` are only applied when a user or model manually calls `vcc-brain-prune` (`packages/opencode-v2/src/tool.ts` `registerPruneTool`). Automatic sweeps pass `maxAgeMs: null` and `maxBytes: null`, so large payloads can remain on disk without bound.

#### Defect 2: `removedTokens` counts only newly stored payloads and ignores notice tokens

In `packages/opencode-v2/src/context.ts` lines 198–205:

- `removedTokens` sums `request.tokens` only for keys in `fresh` (`stored.value.stored`, i.e., keys first persisted during this call). Pre-existing keys that were resolved from the store and replaced in `plan.replacements` contribute zero to `removedTokens`.
- `request.tokens` is the original payload token count (`planTrimBatched` in `packages/core/src/context/trim.ts`), not `original tokens - replacement notice tokens`, so even for fresh keys `removedTokens` slightly overstates the reduction per part.
- Line 141 computes `estimateAfterTrim = estimatedTokens - trimResult.removedTokens` and requests compaction at line 154 when `exceedsThresholds(estimateAfterTrim, ...)` still holds and `decision.fire !== null`.

Pi has the same fresh-only accounting in `packages/pi/src/context-handler.ts` lines 277–284.

Consequence: when a trigger fires after dedup growth (or on a hard-cap crossing) and most trimmable payloads are already in the omission store, `removedTokens` reports only the small fresh fraction. Brain concludes the trimmed request is still over threshold and calls `deps.requestCompaction(sessionID, fired)` on a warm cache even when the actual outbound request after replacements is well below threshold. This undermines the founding rule "Trim before compact, always" (`docs/dev/decisions.md:22`).

#### Defect 3: The context estimator anchors trimmed provider totals onto untrimmed history positions

Code path:

- `packages/core/src/context/tokens.ts` `anchorEstimator` sets `anchoredTokens = input + cacheRead + cacheWrite` and `anchoredMessageCount = messageCount`. `estimateContextTokens` treats `anchoredTokens` as the cost of the first `anchoredMessageCount` messages and adds local `gpt-tokenizer` counts only for `messages.slice(anchoredMessageCount)` (when `anchoredMessageCount <= messages.length`).
- `packages/opencode-v2/src/context.ts` lines 83–86 estimate `event.messages` before trim and record `session.lastMessageCount = event.messages.length`. After trim replaces tool-result parts in place (lines 96–101), message count is unchanged, but the outbound request that actually went to the provider had small omission notices in place of large tool outputs.
- `packages/opencode-v2/src/events.ts` `handleStepEnded` (lines 218–235) then calls `anchorEstimator(tokens, session.lastMessageCount)` using provider token counts measured on that trimmed outbound request.
- On the next turn, `context.ts` receives untrimmed `event.messages` from the host. `estimateContextTokens` adds local tokens only for messages after `lastMessageCount`, assuming the first `anchoredMessageCount` messages are already accounted for by the provider anchor. They are not: `anchoredTokens` covered their post-trim size, while `event.messages` holds their untrimmed size.

Reproduction with core `countRequestMessagesTokens`, `planTrimBatched`, `anchorEstimator`, and `estimateContextTokens`:

- Input: 12 turns of user text plus `read` tool calls with 40,000-character outputs (24 messages).
- Untrimmed local token count: 60,132. Trimmed local token count (`keepRecentTurns: 2`): 10,692.
- Anchored with the provider total for that trimmed request and `messageCount = 24`, estimating on the next turn's untrimmed 24 messages (no new messages added) returns 11,192 tokens instead of 60,132 — a 5.4x undercount.

Downstream effects:

- `exceedsThresholds(estimatedTokens, ...)` at `context.ts:91` can be false while untrimmed durable history is far above `ratio` or `hardCapTokens`. Trim does not run at all, and an oversized untrimmed request goes to the provider on a warm cache.
- `compaction.ts` computes `estimatedTokens = estimateContextTokens(session.estimator, event.messages)` for `compileCompaction` (`requestTokens` in its `summaryTokens >= requestTokens` shrink check and for `receipt.summarized`). It therefore feeds a post-trim-anchored underestimate against untrimmed `event.messages`, distorting both the shrink guarantee comparison and the receipt `summarized` field.
- `events.ts` uses `session.lastEstimate` (set to pre-trim `estimatedTokens` in `context.ts:85`) for `task-complete` `compactFloorTokens` gating and `lastCompactionFailure` backoff estimates. Those checks compare provider-anchored post-trim numbers against untrimmed-history floors inconsistently.

Note also that `anchoredTokens` (`input + cacheRead + cacheWrite`) includes system prompt and tool schema tokens, which `countRequestMessagesTokens` does not count; any calibrated estimator must keep the local and provider bases consistent or absorb overhead explicitly.

#### Defect 4: OpenCode's per-turn snapshot overwrite breaks `(seq N)` pointers on the first post-compaction request

Code path:

- `packages/opencode-v2/src/context.ts` lines 66–81 call `rememberSnapshot` on `event.messages` on every request whenever `isShapingActive(deps)` is true — before compaction, after compaction, and on every subsequent turn.
- `packages/opencode-v2/src/compaction-snapshot.ts` `snapshotNeedsWrite` (line 219) returns `true` whenever `next.count !== previous.count`, including when `count` shrinks. `rememberSnapshot` (lines 251–279) then overwrites `<root>/<sessionID>.json` via `writeCompactionSnapshot`.
- `toSnapshotEvents` (lines 398–422) assigns `seq` as `events.length + 1` over whatever messages are currently in the snapshot file (`toCompilerNode(cleaned, events.length + 1)`). There is no persisted mapping from seq to source message identity across cuts.
- `compaction.ts` compiles `compileCompaction(event.messages, ...)` over the pre-cut message list, so the `(seq N)` pointers embedded in a `vcc` checkpoint name positions in the pre-cut list. On the very next model request after compaction lands, `context.ts` runs `rememberSnapshot` on the post-cut `event.messages` before the model makes its first tool call.
- The checkpoint's `recallGuide` (`packages/opencode-v2/src/compaction-compiler.ts` line 86) explicitly instructs the model: `RECALL: append-only log — nothing is lost. Current conversation only: vcc-brain-recall restores original content: type "seq", id "3-7"...`. That statement is false on OpenCode today.

Reproduction using `rememberSnapshot` (threading `seen` as `context.ts` does), `readCompactionSnapshot`, `resolveRecallSelections`, and `recallFromSnapshot`:

- Initial write: 10 assistant messages with bodies `ORIGINAL_MARKER_1` through `ORIGINAL_MARKER_10`. `recall(type: "seq", id: "3")` returns `ORIGINAL_MARKER_3`.
- Simulated first post-compaction request: 4 messages (`SUMMARY OF EARLIER WORK` plus original messages 8, 9, 10). `rememberSnapshot` returns `wrote: true` on shrink. The snapshot count drops from 10 to 4.
- Now `recall(type: "seq", id: "3")` returns `ORIGINAL_MARKER_9` — silently the wrong message, not an error.
- `recall(type: "seq", id: "10")` returns `[seq 10: not found in this session]` (`missing: 1`), even though original message 10 is still present in the kept tail — it merely moved from positional seq 10 to positional seq 4.

Additional scope of the defect:

- It affects any history shrink observed while shaping is active, not only Brain's `vcc` override: native host compaction or a `shaped` compaction also shrinks `event.messages`, and `rememberSnapshot` overwrites and renumbers the snapshot on the next request.
- After a second compaction, `SessionHistory.load` only returns rows at or after the latest compaction row, so the new `event.messages` renumbers again from a later base.
- The existing comment on `toCompactionNodes` (`compaction-compiler.ts` lines 305–309) states that checkpoint `(seq N)` pointers and snapshot seqs address the same events because both use `toCompilerNode`. That holds only at a single instant when both run over the identical `messages` array. Overwriting the snapshot on later turns breaks it immediately.

Contrast with Pi: `packages/pi/src/checkpoint-map.ts` and `packages/pi/src/recall-snapshot.ts` already fixed this exact problem on Pi. Their comments state that resolution "no longer comes from a rewritten snapshot file (which renumbered history on every cut)", use persisted per-cut checkpoint mappings over the host's append-only session record, and document that "Seq pointers inside older checkpoints name dead ranges; only the latest checkpoint's seqs resolve through the space", refusing `seq`/`result`/`search` closed when a VCC checkpoint lacks a covering mapping rather than returning plausible-but-wrong content.

#### Defect 5: Elided prior-checkpoint markers on OpenCode do not parse in recall

- `packages/core/src/context/compiler.ts` lines 1142–1144 render dropped prior checkpoints as `[checkpoint ${ref}]`, where `ref` is `config.checkpointOrdinals?.get(dropped.seq)` or, when `undefined`, the fallback `` `@ seq ${dropped.seq}` ``. It emits `[checkpoint @ seq 12]`.
- `packages/opencode-v2/src/compaction-compiler.ts` line 89 sets `checkpointOrdinals: null` in `resolveVccCompilerConfig`, so OpenCode always takes the `@ seq` fallback.
- `packages/core/src/context/recall.ts` `resolveRecallReference` for `type === "checkpoint"` (lines 265–290) accepts either an integer ordinal (or `"checkpoint N"`) or a `seq N` string matching `/^seqs?\s+(\d+)$/iu`. `"@ seq 12"` matches neither and returns `invalid checkpoint reference "@ seq 12"`.
- Meanwhile `recallGuide` advertises ``"checkpoint", id "1" (`[checkpoint N]` = dropped)`` — a form OpenCode does not emit under `checkpointOrdinals: null` and, when the fallback does fire, emits in a form recall rejects.

#### Defect 6: Standing specs contradict code and each other on transience and coexistence recall

These contradictions are part of why the external plan inherited confused premises:

- Transience: `.vcc-brain-shared/specs/opencode-v2/implementation.md:26` states "context changes remain outside persisted history and reapply after compaction", and `packages/opencode-v2/src/context.ts:88` repeats "hook mutations are transient". Yet `implementation.md:89` states "the host persists hook-mutated requests into session history", and `docs/dev/decisions.md` line 244 says "OpenCode V2's hook mutations are transient (probe-verified)" while lines 124, 145, and 338 record the 2026-11-30 supersession stating hook-mutated requests are persisted into session history.
- Current host source at `~/opencode` `packages/core/src/session/model-request.ts` (lines 498–565) maps `input.messages` through `SessionHookMessage.toHook` into `shaped.messages` and builds `ai.request` from them without writing hook-mutated messages back to the session store. On this host version, message-content replacements are transient for the outbound request; the 2026-11-30 incident reflected earlier host behavior and rightly motivated the permanent ban on trimming tool-call inputs (`decisions.md:338`). Tool-input trimming must stay banned unconditionally, never conditioned on a transience probe.
- Coexistence recall: `.vcc-brain-shared/specs/reference/coexistence.md:29` states that "per-session recall over own checkpoints... stay on in every mode". In OpenCode `packages/opencode-v2/src/index.ts:425` (`if (isShapingActive())`) only registers `vcc-brain-recall`, `vcc-brain-search`, and `vcc-brain-anchor` when Brain owns shaping at startup. Under cold-start stand-down those tools are absent (consistent with this review session's own tool list: `vcc-brain-read_omitted` and `vcc-brain-prune` present, `vcc-brain-recall` and `vcc-brain-search` absent). Under deferred stand-down (foreign engine detected after registration, see `tool.ts:38`) the tools stay registered and refuse foreign checkpoints at `tool.ts:265–275`. Pi behaves differently again: `packages/pi/src/context-handler.ts:288` registers `read_omitted`, `recall`, and `search` always, with pi-tuck governing only override ownership. `coexistence.md:29` matches Pi's behavior and does not match OpenCode's cold-start behavior.
- Host compaction config drift: `docs/dev/decisions.md:250` refers to host `compaction` config `keep.tokens`. In current OpenCode (`packages/core/src/session/compaction.ts` lines 46 and 275), `keep` is a numeric token count (default `15_000`), used by `splitConversation`/`recentStart`.

### Existing mechanism to preserve carefully: receipt hydration

`ensureSessionHydrated` in `packages/opencode-v2/src/runtime.ts` (lines 317–327) seeds `fired[receipt.trigger] = receipt.tokens` for `kind === "trim"` and `fired[receipt.trigger] = receipt.summarized` for non-manual `kind === "compact"`, merging live `session.triggerState.fired` over disk values, and ignores `refresh` and `refusal` receipts for trigger dedup (unknown future receipt kinds also fall through safely).

Today this is internally consistent because `context.ts` writes a `kind: "trim"` receipt only when `evaluateTrigger` returned `decision.fire !== null` and `session.triggerState` was just stamped with `fired[fired] = estimatedTokens` (`context.ts:109–136`), and `receipt.tokens` stores that same pre-trim `estimatedTokens`.

Two corollaries matter for any future change:

- Never write `kind: "trim"` receipts for deferred, no-op, or purely telemetry decisions, or restart hydration will stamp `fired` for triggers that never fired or never reduced context. Use a separate receipt kind for passive telemetry (precedent: `BrainReminderReceipt` in `packages/core/src/context/receipts.ts`, explicitly log-only).
- Keep `TrimReceipt.tokens` on the same pre-trim basis as live `fired[trigger]` stamping (or update both live state and hydration together) and prove live-vs-hydrated parity with a restart simulation test.

### Host facts from current OpenCode source that constrain the design

Verified against `~/opencode` at commit `556b6e0a61`:

- Native auto-compaction runs before Brain's trim. `packages/core/src/session/runner/llm.ts:331` calls `compaction.compact({ reason: "auto", context: checked, estimate: checkedEstimate })` and `compaction.precompute(...)` (line 346) before `context.request.primary` (which fires `session.hook("context")`) later in the step preparation. `checked` and `checkedEstimate` are pre-hook session context. Brain's transient trim inside `context` never reduces what native auto-compaction measures against `due()`.
- OpenCode already has TTL-aware background compaction. `packages/core/src/session/compaction.ts` defines `PRECOMPUTE_LEAD = 60_000` and `CACHE_MARGIN = 30_000` (lines 160–164). `precompute` (lines 359–429) checks `settings.background && settings.auto`, summarizes on the warm prefix once context is within `PRECOMPUTE_LEAD` of the ceiling, refuses to precompute if `age > cacheLifetime(context.model.cache?.ttl) - CACHE_MARGIN` (line 411), and holds the summary without applying it ("swapping it in now would rewrite the prefix and throw away the cache") until compaction is due. `cacheLifetime` is at line 1058. Defaults are `{ auto: true, keep: 15_000, background: true }` (line 275), with default `buffer` keeping 15% (minimum 16k) free. Any Brain planner operating on OpenCode is interacting with this machinery whether it models it or not.
- `context.session.compact` is a manual host compaction, not a pressure hint. Brain's `requestSessionCompaction` (`packages/opencode-v2/src/events.ts` lines 296–325) calls `context.session.compact({ sessionID })`. On the host (`runner/llm.ts` lines 173–200) that runs with `reason: "manual"`, and `session/compaction.ts:312` explicitly skips only non-manual compactions when `settings.auto` is false (`if (trigger.reason !== "manual" && !settings.auto) return { status: "skipped" }`). Calling `session.compact` forces immediate compaction even for a user who set `compaction.auto: false`.
- Pricing tiers and cache TTL are already in the model catalog. `Model.Info.cost` (`packages/schema/src/model.ts`) is an array of `Cost` entries with `input`, `output`, `cache.read`, `cache.write` in USD per million tokens and optional `tier: { type: "context", size }`. `SessionUsage.calculateCost` (`packages/core/src/session/usage.ts:22`) selects the highest matching context tier — directly relevant above 200k tokens, exactly the range where Brain's default `ratio: 0.8` and `hardCapTokens: 250000` triggers live. `Model.Info.settings.cache.ttl` (`packages/schema/src/provider.ts` lines 69–71) carries the cache TTL duration string. `resolveWindowTokens` in Brain already calls `context.model.list()` (`packages/opencode-v2/src/runtime.ts:278`).
- Step events already carry cost and timestamps that Brain discards. `session.step.ended` (`Step.Ended` durable event) carries `TokenUsage.Info`, `cost`, and the durable event `created` timestamp. Brain's `events.ts` `asHostEvent`/`handleStepEnded` extracts only token counts into `lastStepTokens` and drops `cost` and `created`. Observed telemetry can use real reported cost rather than hand-maintained price multipliers.
- `isCacheCold` has refresh polarity, not request-deferral polarity. `packages/core/src/preamble-refresh.ts:93` returns `tokens === null || tokens.cacheRead === 0` over `session.lastStepTokens`. It has no timestamp, no TTL comparison, and no model identity:
  - False cold right after a warm-up: step N-1 had `cacheRead === 0` and wrote a fresh cache 10 seconds ago; `isCacheCold` still says cold.
  - False warm after a user break: last step before a 30-minute pause read 80k cached tokens; `cacheRead` is still non-zero after TTL expiry, so `isCacheCold` says warm.
  - Model switch: `lastStepTokens` is not keyed by model, so a new provider/model is judged by the old model's cache counts.
  - `null -> cold` means "unknown cache" becomes "act broadly", which is acceptable for bounded preamble refresh (once per fingerprint move) but unsafe as a default for context reduction deferral or trimming.
- Prefix changes happen before `messages` too. Brain's preamble hook mutates `event.system` (`index.ts:342`), preamble refresh re-renders it, task-anchor writes append a `## Task Anchor` section, and `brainUpdates` reminders change appended text. Each of those changes bytes near position 0 and flushes the entire message cache regardless of where trim cuts `messages`. Other plugins on `session.hook("context")` also run sequentially on the same mutable `event` (`packages/core/src/plugin/hooks.ts`), so later hooks can alter bytes after Brain runs.
- The plugin API cannot read pre-cut host history rows on demand. `Context.session` is `SessionDomain` (`packages/plugin/src/promise/session.ts` lines 242–264), which includes `context` but no arbitrary historical message lookup. `session.context({ sessionID })` calls `SessionStore.context`, which is `SessionHistory.load(db, sessionID, "latest")` (`packages/core/src/session/store.ts:248`), and `SessionHistory.load` filters rows to `gte(SessionMessageTable.seq, compaction.seq)` (`packages/core/src/session/history.ts` lines 249–257). Pre-cut rows remain in SQLite but are not returned by `SessionDomain`. Pi's `sessionManager.getEntry` can read pre-cut entries directly; OpenCode plugins cannot. Therefore an OpenCode fix that needs original pre-cut message bodies after cuts must either store originals itself before they leave the projected context or store immutable per-cut snapshots at compaction time — not assume it can fetch dropped messages later from `context.session`.
- Pi cannot supply the inputs `Brain-E` assumes. `.vcc-brain-shared/specs/pi/implementation.md:74` and line 93 document that Pi exposes no prompt-cache report and use a Pi-side `planPiTrim` collector (`packages/pi/src/context-trim.ts:58`) rather than core's turn-aware planner. Pi pressure compaction fires on `turn_end` from `context.getContextUsage()` (`packages/pi/src/triggers.ts` lines 78–131), which transient `context`-event trim does not reduce.

### Why the original plan's specific assumptions fail (summary of misunderstandings)

1. "Omission IDs make re-trimming byte-identical within retention bounds" — false above 200 payloads because automatic pruning deletes index rows, causing continuous ID churn and dead links (Defect 1), and byte/age retention is not automatic.
2. "`removedTokens` tells us how much smaller the trimmed request is" — false after the first batch because it sums fresh keys only (Defect 2).
3. "`estimatedTokens` and `estimateAfterTrim` measure request size around trim" — false after a trimmed step because the estimator mixes trimmed provider anchors with untrimmed history positions (Defect 3).
4. "`isCacheCold` and step counts tell us whether the cache is cold now" — false without timestamp, TTL, and model checks (Host facts).
5. "Deferring warm-cache trim while keeping existing pressure triggers saves money and trims before compacting" — inverted. When trim is deferred or undercounted, `context.ts` still requests compaction if `estimateAfterTrim` exceeds thresholds. Deferring trim on a warm cache therefore pushes the session straight into full compaction on a warm cache, violating "Trim before compact, always". Under VCC coexistence Brain's ratio/hard-cap compaction requests are already dropped by `forwardCompactionRequest` (`index.ts:477`), so Brain's planner cannot coalesce trim with VCC's compaction fires either.
6. "Trim selected tail items only (nearest the tail) to minimize invalidated suffix" — creates cache-destroying holes over multiple turns. Skipping an older eligible item at position A while trimming a later item at position B leaves A untouched; when A is trimmed on a later turn, bytes at position A change and invalidate everything after A, including the previously trimmed tail around B. Today's `keepRecentTurns` aging is naturally monotone from older turns forward and keeps already-omitted notices byte-identical (modulo Defect 1); tail-only cherry-picking breaks that monotonicity.
7. "`session.compact` requests can be co-scheduled as pressure compaction by Brain" — on OpenCode they run as host `manual` compactions that bypass `compaction.auto: false`, so Brain's "pressure scheduler" would be overriding host policy rather than cooperating with it.
8. "Brain's OpenCode snapshot is an append-only log where `(seq N)` and `[checkpoint N]` restore originals" — false on current code (Defects 4 and 5). Also `compileRegion` is a summary compiler, not an in-place history view:
   - It flattens `tool-call` and `tool-result` pairs into plain text lines (`compiler.ts` tool one-liners and `[tool]` result entries). Inserting those frames in place of live history spans either removes real `tool-call`/`tool-result` parts (breaking provider tool-pairing validation and "Pairs, never parts") or duplicates them alongside the real parts (shrinking token savings drastically).
   - `frameCheckpoint` output carries `<compacted-checkpoint>` framing. `toCompilerNode` (`compaction-compiler.ts` lines 253–262) classifies any user text containing both checkpoint tags as `source: { kind: "compact-checkpoint" }`, and `findCheckpointSeqs` (`recall.ts` lines 201–208) counts such events as landed compaction checkpoints. Injecting frames as ordinary messages would make later compactions and recall treat ordinary turns as checkpoints and shift ordinals.
   - `compileRegion` rescales budgets (`scaleBudgets`) and front-elides older entries based on the total size of the slice passed in (`compiler.ts` lines 1075–1153). Even for identical old messages, adding later messages can cross cap thresholds and change how earlier rows are compressed or elided. "Deterministic function" does not mean "stable bytes for an old span as new turns arrive". Non-stationary frame bytes rewrite earlier prefix positions repeatedly.
   - Marginal compression over trim is tiny: default `DEFAULT_VCC_TEXT_TOKENS` is 8,192 tokens (`compaction-compiler.ts:43`), so normal assistant prose is kept nearly verbatim, while bulky tool outputs — the real size drivers — are already reduced to ~40-token notices by trim.
   - `WB-5` only runs while `isShapingActive()` is true, so it does nothing in VCC coexistence sessions at all.
9. "`cacheRead` collapse after a trim is a cache miss (WB-4 oracle)" — false. If a trim removes 40k tokens at position 100k of a 170k-token request, a successful trim is expected to drop `cacheRead` from ~170k to ~100k. That drop is the planned rewrite cost of changing the suffix, not a cache miss. A real cache miss is `cacheRead` falling materially below the longest unchanged prefix when TTL has not expired and system/model did not change. Labeling expected prefix cuts as misses makes the telemetry report failure precisely when trim works as intended.
10. "`status` RPC and TUI can cheaply display per-session savings and decisions (WB-4 / `Brain-C`)" — wrong surface. OpenCode's `status` RPC is location-scoped Brain memory status (`detail` plus partition states) cached per location and refreshed when a top-level session goes idle (`implementation.md:55` and line 60; `tui.tsx`). It is neither per-session nor per-request. Adding live session telemetry there also contradicts `docs/dev/decisions.md:50` ("Omission receipts instead of statistics... If stats become necessary, the log is the data source").
11. "`implementation.md` verifies transience as of 2026-12-22 and trim has shrink guarantees" — transience is contradicted inside `implementation.md` itself (`:26` vs `:89`) and in `decisions.md` (Defect 6). Shrink guarantees are a compaction checkpoint property (`summaryTokens < requestTokens` in `compileCompaction`), not a trim property; trim has no abstention-on-non-shrink contract.
12. Config parsing assumptions (`WB-1` / `WB-6`): `readOptionNumber` in `context-config.ts` (via `options.ts`) checks type, not numeric ranges, and enum `mode` strings need explicit validation. `contextManagement` also merges per-project overrides from `.vcc-brain/config.json` through `parseContextManagementBlock` via `project-config.ts:77–82` and `resolveProjectField`: an invalid project `contextManagement` block warns and falls back to the base block for the whole `contextManagement` field. Adding a nested `cacheCost` object (especially `prices` maps) without deep-merge rules and field-scoped validation would let a small typo in `cacheCost.prices` discard the entire project `contextManagement` override — potentially resetting `enabled` to `false` and disabling trim altogether.

### Workstream-by-workstream verdicts

#### `WB-1` — Pure cache-cost policy model (`Brain-A`)

Verdict: Do not build as specified. Not worth it ahead of measurement.

- Pure, deterministic functions in `packages/core` with explicit result types and table-driven tests are good structure to keep if a policy is ever justified.
- Reject the manual `prices` multiplier model and `mode: "conservative"` / undefined "shrink guarantees" wording. Default prices and TTL should come from `context.model.list()` catalog entries (including context tiers and `settings.cache.ttl`), and unknown cache state must be modeled explicitly rather than forced through `isCacheCold`.
- Building this first (as `Brain-A` demands, "Depends on nothing else; do not touch adapter behavior yet") hard-codes inputs and economics before the estimator and store bugs are fixed and before a single real measurement exists. Defer policy modeling until Phase 5 of the replacement plan produces evidence.

#### `WB-2` — Cache-aware trim gate and coalescing (`Brain-B` for OpenCode)

Verdict: Mostly not worth it. Drop tail-only selection and warm-cache trim-only deferral; salvage the accounting and store fixes.

- Deferral while pressure triggers stay armed causes warm-cache compaction instead of preventing it.
- Tail-only trimming causes cross-turn prefix churn by filling skipped holes later.
- Writing `decision: "defer"` receipts as `kind: "trim"` would corrupt `ensureSessionHydrated` across restarts; leaving `triggerState.fired` stamped after `evaluateTrigger` on a deferred trim would also suppress re-evaluation until growth of `min(10% window, 25,000)` tokens (`dedupDeltaTokens` in `packages/core/src/context/triggers.ts`).
- Salvage: total omitted-token accounting and omission-store identity fixes (Phases 1–2 of the replacement plan) solve the real cache instability. If Phase 5 later proves trim deferral helps, any gate must apply to trim and pressure compaction together, preserve monotone trimming, and maintain explicit defer-aware state.

#### `WB-3` — Unified planner and pressure-compaction ownership (`Brain-D` for Phase 2)

Verdict: Drop `WB-3` Phase 2 (`Brain-D`). Drop folding preamble refresh into a pressure planner.

- Phase 2 (Brain scheduling pressure compaction while foreign VCC owns shaping) reopens the settled 2026-12-02 coexistence boundary (recorded in `.vcc-brain/specs/working-state.md`, where dual pressure drivers regressed sessions and ownership was narrowed to shaping plus pressure on the engine side while Brain kept trim and task-complete). It would create two threshold authorities and issue them through `session.compact`, which runs as host `manual` compaction and ignores `compaction.auto: false`.
- Preamble refresh is a freshness feature with its own `preambleRefresh.enabled` switch independent of `contextManagement.enabled`. It is not competing for a context-reduction budget and should keep its own trigger and gates.
- The one useful insight in `WB-3` — that trim and pressure compaction must not contradict each other — is handled by fixing estimator and post-trim accounting (Phase 2 of the replacement plan) and by never deferring trim alone.

#### `WB-4` — Realized cache-cost telemetry and calibration (`Brain-C`)

Verdict: Worth doing in a reduced, log-only form after fixes land (Phase 4 of the replacement plan). Drop the status/TUI summary and fix the calibration oracle.

- Keep: recording observed step `input`, `cacheRead`, `cacheWrite`, `cost`, timestamp, and model identity, plus prefix-change measurements, in the receipt log with a dedicated non-`trim` receipt kind and no behavior change.
- Change the oracle from "`cacheRead` collapsed = miss" to comparing observed `cacheRead` against expected unchanged-prefix size (computed from actual longest common unchanged prefix of consecutive outbound requests after Brain's hook, with provider cache-block tolerance) while accounting for TTL elapsed time, model switches, and `system` fingerprint changes. Keep expected rewrite cost, payback over subsequent cached steps, and surprise misses as separate measures.
- Use catalog `Model.Info.cost` (with tiering) and provider-reported `Step.Ended.cost` rather than requiring a manual `prices` config block. Keep estimated and observed figures separate.
- Never add per-session telemetry to the location-scoped `status` RPC or TUI status icon.

#### `WB-5` — Deterministic transient frames beyond compaction fire (`Brain-F`)

Verdict: Not worth it. Drop permanently, not defer.

All independent objections hold at once:

- Inactive whenever VCC owns shaping (`isShapingActive()` false), so it never helps VCC-coexistence sessions.
- Relies on a snapshot and pointer stack that loses originals and renumbers seqs after compaction (Defect 4).
- Emits checkpoint-tagged text that `toCompilerNode` reclassifies as `compact-checkpoint` nodes on later turns, corrupting checkpoint ordinals and `findCheckpointSeqs`.
- Flattens tool-call/tool-result pairs into text lines rather than preserving message/part structure ("Pairs, never parts").
- Produces non-stationary frame bytes for old spans as new turns change budget scaling and front elision — causing repeated cache invalidation rather than amortizing one rewrite.
- Saves little beyond existing output trim because `textTokens` defaults to 8,192 and trim already compresses bulky tool outputs to ~40-token notices recoverable via `read_omitted` in every mode.

#### `WB-6` — Specs, config, docs, and evaluation

Verdict: Keep the discipline, fix the details for this repository.

For dispatched sessions in `~/operator-memory`, spell out the actual contracts rather than "existing test/typecheck/lint gates":

- Tests: `bun run test` or `bunx vitest run <files>`; never `bun test`.
- Per-commit checks: `bun run check packages/core` and `bun run check packages/opencode-v2` (plus `bun run check packages/pi` when Pi is touched).
- Final root gate: full unskipped `bun run check` on the final tree (and `bun run lint:md`), saving logs and reading exit codes directly. If `bun install` or `bun add` was run, restore `git config core.hooksPath .git/hooks-local` before committing (`prepare` resets it to `.githooks`).
- Mandatory peer-review battery before declaring code changes done (`code-reviewer`, `pattern-guardian`, `style-enforcer`), work on `main` only, no feature branches, never push, conventional `<type>(<area>): <summary>` commits.
- Public spec/doc style (`.vcc-brain-shared/vcc-brain.md`): H3 headings or below (H2 disallowed), no Markdown tables, no hard-wrapped prose, backticks for code, bold only for important keywords/requirements, English-only, and bump `Last Updated` in modified adapter specs. The external plan itself uses H2 headings, tables, and hard wraps — copying its formatting into `.vcc-brain-shared/specs/` violates repository style.
- Offline evaluation must replay captured real outbound request contents and observed `session.step.ended` records and compute exact byte-prefix overlap between consecutive outbound requests under each candidate policy. Replaying only local token estimates through a policy's own cost formula will merely confirm the assumptions baked into that formula.

#### Pi parity (`Brain-E` in dispatch)

Verdict: Not worth it now. Drop.

Pi has no prompt-cache report (`specs/pi/implementation.md:74`), so the cache-cost signal is missing on its primary input. Pi uses `planPiTrim` (`context-trim.ts`), not the OpenCode `trimRequest` path, so "wire the same decision path" is a second planner change rather than adapter wiring. And Pi's `turn_end` pressure compaction evaluates host `context.getContextUsage()`, which transient trim on the `context` event does not reduce — so deferring Pi trim on warm cache would not prevent Pi compaction at all. Do apply core `store.ts` and `tokens.ts` bug fixes to Pi where Pi already calls those shared modules (Phases 1–2 cover shared accounting and store stability; Pi has no estimator-anchor path because its pressure is host-reported).

#### Companion VCC plan impact (`VCC-4` and related items)

- `VCC-4` ("Optional validated compile preview for Brain's scheduler") exists only to serve Brain's `WB-5` transient frames. Dropping `WB-5` removes its consumer. Skip `VCC-4` and record the skip decision in both research documents (`VCC-4`'s own text already permits recording a skip decision and forbids adding duplicate compiler APIs when Brain has an in-tree port).
- `VCC-1` to `VCC-3` belong to VCC's own engine and are unaffected by this review. `VCC-5` (cut-cost accounting and evaluation hooks in VCC) is complementary to log-only telemetry and should proceed on its own merits without being coupled to a Brain trim gate.

### Recommended direction

Replace `Brain-A` through `Brain-F` with the fixes-first plan in `docs/dev/context-optimization-plan.md`:

1. Fix omission-store identity stability and retention honesty, and fix trim token-reduction accounting (Phase 1).
2. Fix context estimation calibration and post-trim threshold/receipt consistency (Phase 2).
3. Fix OpenCode checkpoint snapshot and pointer integrity so `vcc` checkpoint `(seq N)` and `[checkpoint N]` pointers resolve to real original content after compaction (Phase 3).
4. Add passive, log-only cache and cost telemetry with a correct oracle and no TUI/RPC surface changes (Phase 4).
5. Run offline byte-prefix and cost replay on recorded sessions before designing any cache-cost trim or compaction policy (Phase 5), comparing cheap configuration-level adjustments (such as `compactOnComplete`/`compactFloorTokens` and native `compaction` settings) before considering new code.

Explicitly drop `WB-5` (`Brain-F`), `WB-3` Phase 2 (`Brain-D`), `WB-2` tail-only trimming and trim-only warm-cache deferral, Pi cache-cost parity (`Brain-E`), manual `prices` multipliers (`Brain-A` as designed), and status/TUI cache-savings reporting (`Brain-C` display portion).
