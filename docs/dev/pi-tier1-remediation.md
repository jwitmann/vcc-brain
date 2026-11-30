# Pi Tier-1 Architecture Review and Remediation

Date: 2026-11-30
Status: Remediation complete (Phases 1–5); `vcc` mode retired 2026-11-30 — parsed but behaviorally ignored, pi-tuck detection is the only ownership signal
Scope: `packages/pi`, its shared Core dependencies, and the Pi/Shared Helper cross-session recall paths used by the adapter.

### Review method

This was a static architecture, correctness, performance, and design review. It used the implementation specifications, current source, unit tests, sibling-adapter patterns, and installed Pi type/documentation surfaces. No live provider calls or performance benchmarks were run. Performance findings are algorithmic source findings, not new latency measurements.

The review was independently checked from correctness and architecture/performance perspectives. A direct code reproduction confirmed that checkpoint seq pointers and post-cut snapshot seqs address different messages.

### Executive verdict

Pi exposes the expected Tier-1 surfaces, and several implementation boundaries are sound. It is not yet robustly at Tier-1 parity: post-compaction exact recall, lifecycle generation handling, and the Brain prerequisite need correction before further feature expansion.

No source behavior was changed during the review. This document is the remediation plan and decision record for the subsequent implementation work.

### Standing decision rule

Supplied by the user on 2026-11-30: when a question can be solved by following the existing OpenCode V2 or DeepSeek Harness implementation, that is the correct default unless a concrete Pi harness architectural limitation prevents it. Avoid novel Pi-only designs without such a limitation.

### Verification baseline

The existing package checks passed after the review:

- Pi: 11 test files, 93 tests.
- Helper: 16 test files, 152 tests.
- Formatting, linting, and typechecking passed in both package scopes.

These green results establish a baseline, not coverage of the findings below. Most required regression scenarios are currently absent.

## Blocking findings

### B1. Post-compaction snapshot replacement breaks exact recall and seq stability

Evidence:

- `packages/pi/src/context-handler.ts:374-386` builds each snapshot solely from the current outbound `event.messages`.
- `packages/pi/src/recall-snapshot.ts:162-184` creates a fresh envelope from that projection.
- `packages/pi/src/recall-snapshot.ts:210-225` atomically replaces the entire previous snapshot.
- `packages/pi/src/recall-snapshot.ts:257-280` does not merge with the previous envelope.
- `packages/pi/src/recall-snapshot.ts:149-157` converts the post-cut `compactionSummary` into one user message without retaining the messages it replaced.

Failure mode:

1. Before compaction, the snapshot contains the original messages.
2. After compaction, the live context contains the checkpoint plus kept tail.
3. The next context event replaces the original snapshot with that smaller projection.
4. Original content disappears from the recall store precisely when recall is needed.
5. Existing `(seq N)` pointers become dangling or address unrelated kept messages.

Direct reproduction:

- A pre-cut compiler range containing a user message and assistant answer assigns seq 1 to the user message and seq 2 to the assistant answer.
- A post-cut snapshot containing the checkpoint and one kept-tail user message assigns seq 1 to the checkpoint and seq 2 to the kept tail.
- Recalling the checkpoint's `(seq 2)` therefore returns the kept tail, not the original assistant answer.

The current tests at `packages/pi/test/recall-snapshot.test.ts:153-197` check seq assignment on a hand-built post-cut array, but never perform a pre-cut to post-cut persistence transition and dereference an old pointer.

Required correction:

- Preserve original content independently of the current model projection.
- Give checkpoint seq references a stable mapping to immutable source events.
- Preserve history across multiple compactions, session reloads, process restarts, and branch/navigation behavior supported by the host.
- Add an integration-style unit test that writes original messages, compacts, processes the projected post-cut context, and recalls original text and every checkpoint pointer byte-for-byte.

The ownership of the canonical recall record is decided in Q1.

### B2. A stale asynchronous render can overwrite a replacement session's preamble

Evidence:

- `packages/pi/src/index.ts:24-25` stores `message` and `pending` in factory-local variables.
- `packages/pi/src/index.ts:36-39` awaits initial rendering without a session generation check.
- `packages/pi/src/index.ts:76-87` commits asynchronous refresh results without a generation check.
- `packages/pi/src/index.ts:121-137` clears state on shutdown without invalidating work already in progress.

Failure mode:

1. Session A starts a delayed render.
2. Session replacement clears state; session B starts and completes its render.
3. A's older render resolves afterward and assigns its stale result to `message`.
4. B can receive A's project Brain, cached until another shutdown.

An asynchronous refresh can commit stale content through the same lifecycle gap. This is both a correctness issue and a potential cross-project context disclosure.

Required correction:

- Associate cached renders with session identity and a monotonically increasing lifecycle generation.
- Capture identity before every await and commit only if it remains current.
- Invalidate initial renders and refreshes on shutdown/replacement.
- Add deferred-promise tests where the old initial render and old refresh resolve after the replacement session's render.

### B3. Context management does not enforce the initialized-Brain prerequisite

Evidence:

- Core `renderPreamble` exposes both `loaded` and `initialized`.
- `packages/pi/src/index.ts:149-170` discards `initialized` in `renderMessage`.
- `packages/pi/src/context-handler.ts:352-392` gates trim and snapshots only on configuration.
- `packages/pi/src/triggers.ts:50-90` gates compaction requests only on configuration and usage.
- `packages/pi/src/compaction-shaping.ts:135-163` gates overrides only on configuration and pi-tuck presence.
- Refresh and reminders likewise lack a Brain-availability predicate.

Failure mode:

A Brain-less or failed-load session with context management enabled can trim and irreversibly compact without the durable-knowledge precondition on which lossy compaction relies. Refresh/reminders also run instead of producing the required refusal receipt.

Required correction:

- Track per-session Brain availability as `loaded && initialized` from the same canonical preamble render.
- Fail closed for trim, snapshots/recall maintenance, triggers, compaction shaping/receipts, refresh, and reminders.
- Append one `brain-unavailable` refusal receipt per session.
- Test both an uninitialized Brain and a failed partition load, asserting no enforcement activity and exactly one refusal receipt.

## High-priority correctness and design findings

### H1. `contextManagement.mode: "vcc"` has no behavioral effect

Evidence:

- `packages/pi/src/context-config.ts:1-20` accepts `full` and `vcc`.
- `packages/pi/src/context-config.ts:153-155` exports `isFullPiContextMode`, but no runtime source calls it.
- Parser tests cover the value; behavioral tests do not.

Current behavior in `vcc` mode still includes VCC's compaction override, snapshot maintenance, and same-session recall/search tools. This can create two compaction owners with incompatible checkpoint pointers.

Required correction if the mode remains supported:

- Retain trim, threshold requests, receipts, omission recovery, and cross-session tools.
- Disable VCC's compaction override and same-session snapshot/recall/search ownership.
- Leave shaping and same-session recall to the external engine.
- Add runtime behavior tests for both modes.

The selected mode behavior is specified in Q2. Resolved 2026-11-30 by retiring the mode: parsed but behaviorally ignored (harmless), pi-tuck detection is the only ownership signal — so "no behavioral effect" is now the documented intent, not a defect.

### H2. Trim and compaction do not form a post-trim threshold pipeline

Evidence:

- `packages/pi/src/context-handler.ts:352-403` trims on every enabled context event, even below threshold.
- `packages/pi/src/triggers.ts:50-94` evaluates host-reported usage independently of trim savings.
- No path requests compaction only when the post-trim estimate remains above budget.

Impact:

- Small sessions lose old outputs earlier than necessary and require avoidable recovery calls.
- Repeated trimming changes request contents and can invalidate prompt caches without threshold pressure.
- Compaction can run even when trimming already brought the outbound request below the configured threshold.

Required correction:

- Establish one ordered pipeline: load config, verify Brain availability, maintain recall state, estimate, trim only under threshold pressure, evaluate post-trim usage, request compaction only if still over budget.
- Preserve task-complete behavior and its floor.
- Test below-threshold no-op behavior, trim-sufficient behavior, and post-trim compaction when pressure remains.

### H3. Trigger dedup and failure state do not survive the session lifecycle

Evidence:

- `packages/pi/src/triggers.ts:40-48` keeps dedup only in a module-local map.
- `packages/pi/src/index.ts:121-137` clears it on shutdown/reload.
- `packages/pi/src/triggers.ts:73-94` records the fired marker before dispatch; a synchronous dispatch failure leaves that marker installed.
- `packages/pi/src/compaction-shaping.ts:205-213` handles failed compaction only by clearing pending verbatim attribution.
- `docs/dev/decisions.md:301-305` records the established requirement that dedup survive processes.
- `packages/opencode-v2/src/runtime.ts:292-336` provides the sibling hydration/backoff pattern.

Impact:

- Reopening a continued session can refire an already-satisfied compaction without real growth.
- A failed dispatch can suppress a needed retry.
- Host compaction failure lacks the sibling failure-backoff behavior.

Required correction:

- Hydrate trigger state once per process from durable receipts, with live state winning conflicts.
- Use the existing Core failure-backoff contract.
- Distinguish requested, dispatched, completed, and failed states so failure does not masquerade as success.
- Test reload/restart dedup, dispatch failure, host compaction failure, and backoff expiry.

### H4. Trim receipts store the reduction as the pre-trim estimate

Evidence:

- `packages/pi/src/context-handler.ts:393-401` writes both `tokens` and `removed` from `removedTokens`.
- Core receipt hydration interprets trim `tokens` as the pre-trim context estimate.

Impact:

Receipt-based trigger hydration would restore incorrect fired markers even after H3 is implemented.

Required correction:

Pass the actual host usage/pre-trim estimate into receipt creation, retain `removed` as the reduction, and test `tokens !== removed` where appropriate before relying on hydration.

### H5. Pi indexing can commit records from version A with the hash of version B

Evidence:

- `packages/helper/src/commands/recall-cross/pi.ts:338` reads and parses the file through `ingestPiFile`.
- `packages/helper/src/commands/recall-cross/pi.ts:347` reads the file again to calculate its hash.
- `packages/helper/src/commands/recall-cross/pi.ts:363-369` commits that record set and hash together.

Failure mode:

If Pi appends between the reads, records from A are committed with B's hash. The next sync sees B as unchanged and skips ingestion. The appended turn remains absent until another file modification.

Required correction:

Read the bytes once and derive both records and fingerprint from that same buffer. Add a test simulating an append between otherwise-separate ingestion and fingerprint reads.

### H6. The compaction shrink guard compares against whole-context tokens

Evidence:

- `packages/pi/src/compaction-shaping.ts:88-93` passes `preparation.tokensBefore` as the comparison budget.
- `packages/pi/src/compaction-compiler.ts:310-312` abstains only when `summaryTokens >= tokensBefore`.
- Pi defines `tokensBefore` as context tokens before compaction, including the kept tail.

Failure mode:

A checkpoint larger than the discarded summarized range can pass the guard whenever the kept tail is large enough. The post-compaction context can therefore grow despite the claimed shrink guarantee.

Required correction:

Compare summary size with the estimated discarded range, including prior-summary and split-turn-prefix accounting as applicable. Add a case with a small summarized range and large kept tail.

### H7. Refresh plus reminder can permanently cache a one-shot reminder

Evidence:

- `packages/pi/src/refresh.ts:143-195` refreshes first and then appends a reminder to the resulting content.
- `packages/pi/src/index.ts:76-87` caches all returned content whenever `refreshed` is true.

Failure mode:

If refresh and a Brain-update reminder fire together, the reminder becomes part of the cached stable preamble and continues to be injected on later calls. Only reminder-only appends currently remain ephemeral.

Required correction:

Return fresh base content separately from ephemeral additions. Cache only the fresh base preamble; append the reminder to the per-request message afterward. Add a test where both fire on the same context event and the next event contains no reminder.

### H8. The configured Pi agent directory is ignored

Evidence:

- Settings loading uses `~/.pi/agent/settings.json` through `packages/pi/src/context-handler.ts:49-75`.
- pi-tuck detection uses the same hardcoded agent directory at `packages/pi/src/compaction-shaping.ts:121-126`.
- Helper discovery uses `~/.pi/agent/sessions` through `packages/helper/src/commands/recall-cross/pi.ts:39-41`.
- Pi documents `PI_CODING_AGENT_DIR` and SDK `agentDir` overrides.

Impact:

Non-default Pi installations can silently lose configuration, compaction deferral, and cross-session discovery.

Required correction:

Resolve the effective agent directory through host-supported context where available, with environment/default fallback for Helper subprocesses. Test an overridden directory for settings, pi-tuck detection, and indexing.

## Performance and scaling findings

### P1. Every Pi cross-session operation performs whole-corpus ingestion

Evidence:

- `packages/helper/src/commands/recall-cross/pi.ts:336-358` ingests before checking the stored hash.
- `packages/helper/src/commands/recall-cross/pi.ts:127-145` reads, decodes, splits, and parses the complete JSONL file.
- `packages/helper/src/commands/recall-cross/pi.ts:248-271` materializes all records before insertion decisions.
- Changed and unchanged files are read again for hashing at line 347.
- `packages/helper/src/commands/recall-cross/query.ts:240-243,302-312` also runs DSH synchronization for Pi-scoped operations.

Impact:

Every call scales with the total discovered corpus rather than changed sessions or query results. Unchanged Pi files incur full parsing, allocation, and double reads. A Pi-only operation can additionally fail because an unrelated DSH sync fails.

Required correction:

1. Use a path-derived source key so indexed state can be queried before parsing the session header.
2. Add a cheap metadata gate, using mtime/size where sound and content hashing for changed or ambiguous files.
3. Read changed files once and derive parsing and fingerprinting from the same bytes.
4. Make harness selection control synchronization as well as result filtering.
5. Preserve the Helper process boundary; do not move SQLite into the Pi adapter.

Tests must prove that an unchanged second sync performs no JSON parsing/content read and that Pi-only operations never invoke DSH or OpenCode synchronization. These are call-count tests, not benchmarks.

### P2. Snapshot maintenance cleans the whole history and cleans it twice on writes

Evidence:

- `packages/pi/src/recall-snapshot.ts:266` builds a complete cleaned snapshot on every enabled context event.
- `packages/pi/src/recall-snapshot.ts:270` calls `writePiSnapshot`.
- `packages/pi/src/recall-snapshot.ts:220-225` builds the same snapshot again, serializes the entire envelope, and rewrites it.
- The growth guard at `:187-198` uses only version/count/last tool-result ID, so equal-cardinality changes can be missed.

Impact:

Unchanged requests incur O(history) cleaning/allocation. Changed requests incur that work twice plus O(history) serialization and disk rewrite. The guard avoids some writes but not the repeated computation.

Required correction:

The Q1 recall-store decision should eliminate duplicate full-content snapshots or make persistence incremental. At minimum, pass an already-built envelope into the writer and use a real host cursor/content revision instead of count plus last tool-result ID.

### P3. Settings and refresh work repeat within a single model call

Evidence:

- `packages/pi/src/index.ts:48-75` invokes context config and Brain config loading separately.
- Both reach `readPiVccBrainBlock`; the comment at `context-handler.ts:51-54` incorrectly claims one event never reads the settings twice.
- Trigger and compaction events add further settings reads.
- When refresh or reminders are enabled, `refresh.ts:147-164` performs a recursive Brain fingerprint on every context event.

Required correction:

Load and validate one settings object per event, derive all feature blocks, and pass the resulting config through the pipeline. Preserve the single shared fingerprint for refresh and reminders. Do not add filesystem watchers without profiling evidence.

### P4. Tool-time recall duplicates whole-snapshot projection

Evidence:

- `packages/pi/src/context-handler.ts:245-275` resolves a reference and then recalls it through separate calls.
- `packages/pi/src/recall-snapshot.ts:391-409` constructs a new event session in each operation.
- `packages/pi/src/recall-snapshot.ts:370-372` rebuilds all events and the seq map on each construction.

Required correction:

Resolve and execute one recall operation against the same constructed session view. This is secondary to fixing the underlying recall-store design.

## Robustness and shared recall findings

### R1. Concurrent snapshot and omission writes are not serialized

Evidence:

- Snapshot writers share `<session>.json.tmp` at `packages/pi/src/recall-snapshot.ts:210-225`.
- `packages/pi/src/context-handler.ts:379-392` has no per-session write queue.
- Core omission batches read the index and allocate IDs independently at `packages/core/src/context/store.ts:63-105`.

Failure mode:

Concurrent snapshot writers can overwrite a shared temporary file or make one rename fail. Concurrent omission batches can allocate the same `omitted-NNN` ID for different payloads, overwrite that payload, and append multiple keys pointing to it.

Required correction:

Serialize snapshot/store/prune operations per session, or make the storage primitives independently concurrency-safe with unique temporary names and atomic ID/index allocation. Add concurrent distinct-payload and distinct-snapshot tests.

### R2. Full-session recall silently returns only 200 turns

Evidence:

- `packages/helper/src/commands/recall-cross/query.ts:330-345` applies `LIMIT 200` and renders no truncation/continuation marker.
- The Pi tool describes the operation as restoring full turns.

Impact:

A session with 250 turns omits its newest 50 turns from the purported full recall. Existing tests use only small sessions.

Required correction:

Use the bounded seq-range contract decided in Q3, with visible range and continuation metadata. Add a session containing more than 200 turns.

### R3. Helper failures and cancellation are not represented safely

Evidence:

- `packages/pi/src/search-sessions.ts:24-38` captures Helper output with default `execFile` buffering.
- Both tool executions ignore `HelperRunResult.exitCode` at `:99-100` and `:157-158`.
- Both discard the tool abort signal at `:63` and `:128`.

Impact:

Partial stdout accompanying a failure can look like successful recall. Large output can hit the default buffer limit. Cancelled tools leave Helper and whole-corpus synchronization running until completion or timeout.

Required correction:

- Propagate nonzero exits as failures, never as normal partial recall.
- Define explicit output bounds and truncation diagnostics.
- Forward cancellation to the child process.
- Test nonzero-with-stdout, oversized output, and cancellation.

### R4. A transient ingestion failure can delete valid indexed history

Evidence:

- `packages/helper/src/commands/recall-cross/pi.ts:338-350` adds a source to `seen` only after successful ingestion.
- The orphan sweep at `:381-394` deletes sources absent from `seen`.

Failure mode:

An existing file that temporarily cannot be read or parsed is treated as absent, and its previously indexed rows are deleted even though the file remains on disk.

Required correction:

Mark every discovered on-disk file as present independently of ingest success. Preserve rows for skipped files and delete only sources confirmed absent. Test a previously indexed file that later fails ingestion.

### R5. Unreadable settings are silently treated as absent

Evidence:

`packages/pi/src/context-handler.ts:56-62` catches every `readFile` error and returns `undefined`.

Impact:

`EACCES`, `EIO`, and transient I/O errors silently disable features rather than taking the documented fail-loud path.

Required correction:

Return defaults only for `ENOENT`; report all other read failures. Add missing-file and permission/I/O-error tests.

### R6. Shared forget is not failure-atomic or concurrency-safe

Evidence:

- `packages/helper/src/commands/recall-cross/index.ts:321-348` deletes rows before persisting the tombstone.
- The forget log is updated through whole-file read-modify-write.

Failure mode:

A log-write failure allows the next sync to resurrect a forgotten session. Concurrent forgets can overwrite each other's tombstones. This matters especially when forget is used for sensitive history.

Required correction:

Serialize forget operations and durably append the tombstone before deleting indexed rows. Use atomic append/locking rather than whole-file replacement, and define recovery if database deletion fails after the tombstone lands. Test injected log-write failure and concurrent forgets.

This is shared Helper behavior rather than Pi-only code. Q4 includes its correction in this remediation.

### R7. The first-query cold-index guard is bypassed by setup

Evidence:

- `packages/helper/src/commands/recall-cross/query.ts:385-390,415-419` calls `ensureRecallIndexPaths` first.
- That setup creates the SQLite file.
- `queryRecall` and `recallSessionTurns` then test for file existence at `:228-239` and `:291-301`.

Impact:

The intended "run recall-cross index first" cold-start branch is unreachable on a fresh machine; the query proceeds into synchronization instead.

Required correction:

Determine cold-start state before database creation or return an explicit initialization marker from setup. Add a first-run test with no existing index.

## Architecturally sound aspects to preserve

- One model-boundary `context` handler avoids same-event replacement clobbering and makes trim/refresh/reminder/prepend ordering explicit.
- Preamble rendering uses lazy single-flight coalescing and separates canonical diagnostics from fatal unexpected failures.
- Pi remains a thin adapter over shared compiler, trigger, omission, recall, search, and receipt primitives.
- Outputs-only trim leaves executable tool-call inputs untouched and persists payloads before inserting omission notices.
- Compaction reuses Pi's computed cut, never cancels host compaction, defers to pi-tuck, and verifies persisted-summary equality before claiming a `vcc` receipt.
- pi-tuck namespace discipline and registration tests provide a useful coexistence baseline.
- Helper owns SQLite and foreign session-store access, keeping database machinery out of the Pi bundle.
- Existing module maps are at least cleaned by session ID on shutdown; consolidating them must preserve that lifecycle discipline.

## Target architecture

### One generation-aware Pi session runtime

Own session identity, generation, Brain availability, config, trigger state, refresh state, pending compaction attribution, hydration, and per-session write serialization in one place. Session shutdown invalidates asynchronous work and releases only that session's state. Durable receipts/backoff remain the persistence source where they already encode the required truth.

### One ordered context pipeline

Load config once, render/resolve Brain availability, maintain the chosen recall record, estimate and trim under pressure, evaluate post-trim compaction needs, refresh the base preamble, append ephemeral reminders, and prepend the result. No independent feature handler should make a conflicting lifecycle or availability decision.

### Immutable recall identity

Original content must not depend on the latest model projection. Checkpoint pointers require stable source-event mappings that survive compaction, reload, restart, and subsequent compactions. Incremental persistence should replace full-history cleaning and rewriting where the selected design permits it.

### Changed-file, harness-scoped Helper synchronization

Use path-derived source identity, cheap unchanged-file gates, single-buffer read/hash/ingest, and harness-scoped synchronization. Keep ranking and SQLite ownership in Helper. Preserve forgotten/tombstoned sessions and existing rows through transient source failures.

## Proposed implementation sequence

1. Add the generation-aware session runtime, Brain gates/refusal receipts, and per-session write serialization.
2. Implement the Q1 recall-store decision and stable checkpoint pointer mappings; prove pre-cut/post-cut/restart/multi-compaction recall.
3. Repair trim thresholds, trigger hydration/failure behavior, receipt estimates, and mode semantics.
4. Repair Helper single-buffer and harness-scoped synchronization, unchanged-file gates, orphan handling, and cold-start behavior.
5. Repair refresh composition, config loading/agent-dir handling, recall pagination, Helper cancellation/errors, and forget safety.
6. Run focused fail-before/pass-after coverage, independent peer review, package gates, and the full workspace gate before declaring completion.

Each phase should produce focused conventional commits on `main`; no branches, pushes, or PRs.

## Open questions

Only genuine design/product choices are listed here. Contract violations and reproducible defects above require correction regardless of these answers.

### Q1. What should own the canonical same-session recall record?

Status: decided — Pi-native entries plus adapter-owned pointer metadata.

Pi's append-only session entries are the canonical original-content source, following DSH's durable-log approach. The adapter persists only the checkpoint-to-source seq mappings needed to keep references stable across compaction and restart. Do not build a second full-content event log or retain full-snapshot merging as the long-term design.

Options:

- Pi-native content with adapter-owned pointer metadata: use Pi's append-only session entries as the original-content source and persist only checkpoint-to-source seq mappings. This avoids a second full-content store and repeated snapshot rewrites, but depends on careful current-branch/host-entry mapping.
- Adapter-owned immutable event log: append cleaned host events and checkpoint mappings to an adapter store. This gives the adapter direct control over projection and recall, at the cost of duplicate content storage and incremental-write complexity.
- Minimal merged snapshots: retain and merge previous snapshot segments with new post-cut events. This is the smallest change, but preserves full-envelope rewrites and leaves more identity/growth edge cases to solve.

### Q2. Should `contextManagement.mode: "vcc"` be implemented or removed?

Status: superseded 2026-11-30 — the mode was implemented, then retired: pi-tuck detection already answers the ownership question, so a second source of truth could only disagree. The value is still parsed (existing configs keep working) but behaviorally ignored; Pi always behaves as `full`.

No Pi harness limitation prevents the established split. In `vcc` mode, retain trim, threshold requests, receipts, omission recovery, and cross-session tools; disable VCC's compaction override and same-session recall/search ownership.

Options:

- Implement the OpenCode-style external-engine split, preserving trim/triggers/omission recovery while disabling VCC's override and same-session recall ownership.
- Remove/reject the setting until external-engine ownership is implemented, leaving only the currently functional behavior explicit.

### Q3. What should full-session cross-session recall return for long sessions?

Status: decided — bounded seq ranges.

Seq is already public, stable, inspectable, and append-oriented, so it is the continuation mechanism; do not introduce opaque cursor state. An unspecified recall returns the first 200 turns and reports the returned range, total, and next `fromSeq` when more turns exist. Callers may request exact ranges directly. Responses remain bounded and retries/random access are deterministic.

Options:

- Bounded pages with a visible next cursor/continuation, keeping default output bounded and allowing deterministic follow-up pulls.
- Explicit seq ranges with a bounded default range and clear range metadata.
- Unbounded full recall, which matches the simplest meaning of "full" but risks excessive tool output and subprocess buffering.

### Q4. Should remediation include the shared recall/Helper defects in the same effort?

Status: decided — include shared fixes now.

Pi depends directly on these paths, and one correct shared implementation prevents harness drift. Land shared changes in focused commits with Pi, OpenCode, and DSH regression coverage where applicable.

Options:

- Include shared correctness fixes now, with separate focused commits and sibling regression coverage, because Pi directly depends on these paths.
- Land Pi-local blockers first and schedule shared forget/query/runtime hardening as a follow-up.

## Decision log

- 2026-11-30 standing rule: follow OpenCode V2 or DSH behavior whenever portable; require a concrete Pi harness architectural limitation for a deviation.
- 2026-11-30 Q1: use Pi-native append-only session entries as canonical recall content and adapter-owned checkpoint-to-source pointer metadata. Remove full-content snapshot replacement rather than migrating it to another duplicate store.
- 2026-11-30 Q2: implement OpenCode-style `contextManagement.mode: "vcc"`; external VCC owns shaping and same-session recall while Pi retains trim, triggers, receipts, omission recovery, and cross-session tools. Superseded same day: `vcc` mode retired — parsed but ignored (harmless), pi-tuck detection is the only ownership signal.
- 2026-11-30 Q3: use bounded seq ranges for long cross-session recalls. Default to the first 200 turns, report returned/total ranges and the next `fromSeq`, and permit explicit ranges; no opaque cursor state or unbounded output.
- 2026-11-30 Q4: include shared Helper correctness fixes in this remediation, separated into focused commits with sibling regression coverage where applicable.
- 2026-11-30 Phase 1 complete: generation-aware session runtime, Brain gates with exactly-once refusal receipts, per-session write serialization, stale-render guards. Review fixes folded in (canonical empty-activity state, best-effort refusal, fail-closed refresh construction, initialized threading, availability clearing on proven-unloaded renders). Full workspace gate green (85 files, 768 tests).
- 2026-11-30 Phase 2 complete: Q1 Pi-native recall record with stable checkpoint mappings. Seq→source-entry mappings persist per verbatim compaction (reference-checked against the preparation, split-turn prefix included); recall/search resolve through `getEntry` plus the live tail, with honest gaps (missing, never shifted neighbors), ordinal-addressed checkpoint texts outside the seq space, and an unmapped-cut refusal instead of plausible-but-wrong seqs. Snapshot persistence deleted. Review fixes folded in (B1–B6, S1–S5: split-turn mapping, gap honesty, entry-count drift guard, tail-after-mapped-cut, prev-checkpoint by entry reference, unmapped-cut gate; serialized mapping appends; spelling-parity test). Full Pi gate green (14 files, 127 tests).

## Implementation progress

- Phase 1 (done): session runtime + Brain gates + serialization + stale-render guards. Residual known limitation: with refresh disabled, a Brain deleted mid-session stays marked available until a fresh render proves otherwise (no per-event disk re-read by design; refresh-enabled setups self-heal through the fingerprint plus fresh-render clearing). Scheduled for the Phase 3 pipeline / Phase 5 hardening, which own availability revalidation.
- Phase 2 (done): recall identity + stable pointers + mapping persistence + tool rewrite. Residual known limitations: context edits are not applied at resolve time (recall renders entries as stored; same as the snapshot model it replaces); mapping install depends on the live-projection/message-reference contract with the host (a diverged projection installs nothing and recall degrades honestly).
- Phase 3 (done, this commit): trim/threshold pipeline, trigger hydration + failure/backoff/dispatch state, receipt estimates, `vcc` mode split.
- Phase 4 (done): single-buffer Pi sync with hash-before-parse, stat (mtime/size) unchanged gate, path-derived source keys, seen-before-ingest orphan preservation, harness-scoped query/recall sync, CLI-wrapper cold-start guard. Pi-only operations never invoke DSH/OpenCode syncs; unchanged second syncs parse nothing.
- Phase 5 (done): fail-loud settings (R5), agent-dir override (H8), cacheable/error-base refresh split (H7), memoized single settings read per event (P3), root-presence availability revalidation (residual) + fingerprint-failure fail-closed, discarded-range shrink guard (H6), helper failure/cancellation/buffer propagation (R3), bounded seq ranges with continuation footers (R2/Q3), tombstone-first append-only forget (R6). P4 confirmed resolved by Phase 2 (single constructed recall space per tool call). Pre-existing unused import in Pi triggers test removed (gate).
