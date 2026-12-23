# Design Decisions

Append-only log of context-management design decisions, imported from the
design repository at conversion time. Newest entries go last; never rewrite
an entry — supersede it with a dated note.

> Import note (2026-11-20): ported from the context-management design repo.
> Scope strings updated to `jwitmann`. Two deltas since the originals were
> written: (1) the operator tools were unified to hyphen form —
> `vcc-brain-read_omitted`, `vcc-brain-recall`, `vcc-brain-search` — so the
> `vcc-brain:read_omitted` colon form below is historical record, not current
> behavior; (2) the supplement-plugin fallback (last section) never
> triggered — the feature shipped in-tree.

### Deterministic triggers instead of model decisions

DCP exposes a compress tool and lets the model decide when to compress. That
burns tokens on decision-making, behaves unpredictably across models, and can
fire mid-task. The user's actual requirement is three plain rules: on task
completion, above a window ratio, above a hard cap. Rules need no model.

### Trim before compact, always

Trimming is lossless (content moves to disk with an ID) and keeps turn
structure intact. Compaction is lossy. The cheap, reversible operation runs
first; the expensive, irreversible one runs only when still over budget.

### Pairs, never parts

A tool call without its result (or vice versa) corrupts provider payloads.
DCP's session corruption bugs on V1 traces back to per-session ID bookkeeping
drifting from the transcript. Here, a call-result pair is the atomic unit:
omitted whole or left whole. No separate ID ledger exists.

### No deduplication strategy

DCP's dedup (same tool, same arguments, keep the last output) invalidates the
provider's prompt cache at the dedup point and requires exact-argument matching
across turns. On providers with prefix caching this can cost more than it
saves. Deferred until measurements justify it.

### The Brain replaces compression quality

Magic Compact and DCP fight to keep summaries faithful because the summary is
all that survives. In VCC Brain, durable knowledge already lives in Brain
documents. The compaction prompt therefore references partition paths rather
than embedding content, and the agent writes decisions down before compaction
runs. Summaries can afford to be terse.

### Omission receipts instead of statistics

DCP ships a TUI panel and token-savings stats. This design appends one line to
a log file per operation. The user asked for behavior, not observability
tooling. If stats become necessary, the log is the data source.

### V2-native hooks only

V1 hooks (`command.execute.before`, `experimental.chat.messages.transform`) are
the reason DCP and Magic Compact fail on V2: `sessionID` is not reliably
visible there. Everything here uses `ctx.session.hook("context")` and
`ctx.session.hook("compaction")`, where `event.sessionID` is part of the
documented V2 surface, plus `ctx.tool.transform` for the retrieval tool.

### The Brain is a hard prerequisite, not an integration

This design accepts terse, lossy summaries because durable knowledge already
lives in Brain documents: decisions are written down before compaction, and
the compaction prompt references partition paths instead of inlining content.
Making the Brain optional would reintroduce the summary-fidelity problem that
DCP and Magic Compact fought — the summary as the only surviving record. The
feature therefore refuses to enable without VCC Brain rather than
degrading to unprotected compaction.

### Operational state lives outside the Brain

The Brain's three partitions (`~/.vcc-brain/user/`, `.vcc-brain/`,
`.vcc-brain-shared/`) are curated knowledge, mapped by catalogs and read
deliberately. Omission stores and receipt logs are session-scoped machinery:
ever-appending, keyed by session ID, meaningless as durable knowledge. Placing
them inside a partition would pollute catalogs and invite agents to treat
them as knowledge. They therefore live under `~/.vcc-brain/state/`, a sibling
of the user partition, and never appear in any catalog.

### One file per omission, not one cache per session

Magic Compact stored all omissions for a session in a single JSON cache with
sequential content IDs (`omitted-001`, `omitted-002`, ...). That layout is
rejected here: a per-session JSON file is a read-modify-write bottleneck and a
single point of corruption, and its content IDs reset per session, making
receipt lines ambiguous across sessions. The store uses one file per omitted
payload (`<sessionID>/<contentID>`), so writes are append-only, recovery
reads one file, and a corrupt entry costs exactly one payload.

### The design answers the author's published constraints, verified from source

Upstream provides no implementation guide for the roadmap item — the entry is
one line ("Custom strategies for compaction, pruning, and context
management"). But the repository publishes constraints the design must
satisfy, and each is now verified against vcc-brain commit `e394f1c`:

- The README roadmap promises "an explicit on/off switch" for every feature.
  The `enabled` flag, off by default, is an upstream requirement, not a local
  invention.
- `docs/comparison.md` rejects compression as a memory substitute: "a
  historian model rewrites old conversation while under context pressure
  while persisting zero inspectable project truth," and "No summarizers, no
  black-box retrieval." The Brain-first contract is the answer: knowledge is
  documented before compaction, omission payloads and receipts sit on disk in
  plain text, and compaction prompts reference Brain paths. Compaction here
  removes bulk; it never becomes the record.
- The core philosophy prefers agent-driven flows, with harnesses injecting
  only context and thin UI. The pre-compaction Brain update is therefore an
  agent prompt, not harness logic.
- The OpenCode V2 index describes the preamble as immutable per session,
  injected through the model-boundary context hook. Trim must never touch
  injected system or preamble parts; it operates on history parts only.
- The core package is currently read-only ("Read-only memory module").
  Runtime omission and receipt writes in `packages/core/src/context/` are a
  new precedent to flag in the upstream proposal; the helper package owns
  setup-time filesystem work, not runtime state.

### Trim rewrites the request transiently; idempotency lives in the omission store

[Superseded 2026-11-30 by "Tool-call inputs are never trimmed" below: hook-mutated requests ARE persisted into session history as the record, so the "durable history is never touched" premise is false. Trim still rewrites the outbound request every time, but only tool-result parts are ever replaced — tool-call inputs pass through byte-intact.]

The V2 hook event is the outbound model request itself: `system`, `messages`,
and `options` are mutable, hook callbacks return void, and mutation is the
intended mechanism (verified in `@opencode/plugin` 2.0.14 type definitions,
against OpenCode v2.0.22). Trimming therefore rewrites each request as it
leaves; durable history on disk is never touched. That makes trim safe to
re-apply every request and keeps the store as the only record that must be
consistent.

A consequence: Magic Compact's `trimmed: true` part metadata relied on
durable server-side mutation and cannot serve as the idempotency marker
here. The omission store already records every trimmed part ID per session,
so that record is the marker; the structured notice text remains the
in-context signal for the model. The plugin KV storage domain
(`ctx.storage`) was considered for this state and rejected: receipts and
omitted payloads must be plain-text files a human can open, not opaque KV
entries.

### Hook mutations are transient — confirmed at runtime

[Superseded 2026-11-30 by "Tool-call inputs are never trimmed" below: the v2.0.22 probe held for message/part metadata markers, but content replacements in tool-call inputs ARE persisted into session history (observed: a `"[Omitted]"` write input stored with `truncated:false`, later copied into a live `write`). There IS a channel through which a trim persists — executable fields — so inputs are no longer redacted at all.]

The earlier decision to trim by transient request rewriting rested on the
`@opencode/plugin` 2.0.14 type definitions. Runtime probing on OpenCode
v2.0.22 closed the loop: markers written into message and part metadata
inside the `context` hook never reappeared across nine invocations of one
session. Durable history on disk is never rewritten by hook mutations, so
idempotency through the omission store and re-trimming from source on every
request are not just safe but required — there is no channel through which a
trim could persist accidentally.

### Token estimation is local over the outbound request, anchored on provider counts

The type-level plan read provider token counts from message infos. Runtime
probing on v2.0.22 invalidated it: `ctx.session.get` reports session-level
cumulative aggregates (input, output, reasoning, cache read/write, cost)
useful for calibration but useless as current context size, and
`ctx.session.context` returns inbox-style items with no token fields. The
estimator therefore runs `gpt-tokenizer` over `event.messages` inside the
`context` hook, where the full outbound request is already in hand. Accuracy
is anchored on the event stream: `session.step.ended` carries the step's
provider token counts (verified on v2.0.22: a request's true size was input
plus cache read plus cache write), so the estimator can adopt the last
step's provider total and locally count only what arrived since, instead of
re-tokenizing the whole history every request. Residual inaccuracy is
acceptable because trim is lossless and thresholds are policy, not hard
limits.

### Task-complete compaction is conditional on a todo signal

Superseded by "Task-complete compaction keys on the host's terminal-run
signal" below; kept for the record.

The target behavior includes compacting when the task is done, but vanilla
OpenCode v2.0.22 exposes no todo tool to the model: the probe registry lacks
it, the binary's migration notice tells V1-era sessions that `todowrite` "is
no longer available and must not be called", and upstream issue 42421 records
the maintainer's "This is intentional in V2. The TODO tools are not currently
planned." The todo machinery still exists in V2 core (`SessionTodo` service,
`TodoWriteTool` on dev) but is not in the direct tool catalog and has no
plugin-facing state API; `todowrite` seen in some setups is injected by outer
harnesses, not OpenCode. The trigger therefore observes whichever todo tool
the harness registers, through `tool.hook("execute.after")`, and is inert
when none exists. The alternative — dropping the trigger — is rejected: it
is part of the owner's target behavior and works today in harnesses that
provide a todo tool. The upstream proposal can cite issue 42421 and suggest
VCC Brain either registers its own todo tool (the ecosystem already does this,
e.g. third-party V2 todo plugins) or advocates re-exposing the built-in.
Upstream recommends no replacement: issue 42421 was closed as not planned
without an alternative, and the reporter's own workaround is a plain file the
agent maintains itself — which is also the VCC Brain-consistent answer, since
a plan document in the Brain doubles as a task list the agent already owns.

### Task-complete compaction keys on the host's terminal-run signal

The todo-based signal is rejected. Vanilla V2 removed the todo tool
deliberately (issue 42421), so a trigger built on todo state is dead in the
default configuration — speculative compatibility behavior, which upstream's
own style rules forbid. The host publishes the honest version of the same
signal, verified at runtime on v2.0.22: `ctx.event.subscribe` streams
`session.execution.succeeded`, `session.execution.failed`, and
`session.execution.interrupted` as distinct durable events at a run's
terminal transition. (`session.idle` exists in the schema but never fired in
headless runs; the execution events are the reliable surface.) Compacting on
`succeeded` alone leaves failed and interrupted runs untouched, so full
context survives for diagnosis. Compaction requested from the event handler
executes immediately as its own run after the terminal transition — the next
task starts with compacted history. This is deterministic, first-party, and
host-observed rather than model-self-reported. The size floor
(`compactFloorTokens`) and dedup are load-bearing: the probe watched a naive
handler schedule a fresh compaction after every successful run, including
the run that had just compacted.

### The retrieval tool uses the native namespace, not a name prefix

Magic Compact's `read_omitted_content` became `operator_read_omitted` in
early drafts of this spec — a prefix embedded in the tool name. That form is
rejected. V2 provides a first-party namespace mechanism
(`ToolEditor.namespace` registers a `Tool.Namespace` of name plus
description; tool options and tool-call parts carry `namespace` separately
from `name`), and VCC Brain's own convention is colon-namespaced:
`vcc-brain:user-init`, `vcc-brain:project-init`, `vcc-brain:index`,
`vcc-brain:repair`, plugin ID `jwitmann.vcc-brain`. The tool is
therefore `read_omitted` under the `operator` namespace, presented as
`vcc-brain:read_omitted` — consistent with the command surface and with no
prefix logic to maintain.

Import note: the colon form above is the decision as originally recorded.
The tools were later unified to hyphen form (`vcc-brain-read_omitted`,
`vcc-brain-recall`, `vcc-brain-search`) because the colon form never reached
the model surface on OpenCode; see the repo history. Current behavior uses
the hyphen names.

### Double compaction is coordinated, not prevented — and Magic Compact never had the problem

Magic Compact contains no auto-compaction handling anywhere in its source,
because its compaction is durable: it forks the session, summarizes, and
rewrites history server-side, so the host's context accounting sees the
shrunken history and native auto-compaction cannot fire until the window
refills. OpenCode V2's hook mutations are transient (probe-verified), so this
design's trim shrinks only the outgoing request while durable history stays
full-size — the coordination problem is an artifact of V2's hook semantics,
not a design oversight.

Coordination therefore relies on three independent exits: the host
`compaction` config block (`auto`, `keep.tokens`, `buffer`) can disable or
retune native compaction; thresholds are aligned so the plugin acts first;
and the `compaction` hook short-circuits a host-initiated compaction by
setting `result` when context sits below the plugin's own thresholds —
issue 27366's skip flag without upstream changes. The first two exits are
verified (config schema, threshold arithmetic); the third rests on the
official plugin documentation ("the hook receives the transcript being
summarized"), with runtime confirmation deferred as non-blocking: even if
the hook does not fire for host-initiated compactions, the worst case is a
wasted summarization pass and a receipt-visible summary-of-a-summary, never
data loss. [Superseded: the short-circuit exit is rejected in the final
section below — live verification showed setting `result` replaces history
with the note instead of skipping compaction.]

### Compaction scheduling should respect prompt-cache economics (inference)

The roadmap item "Cache-Aware Preamble Rendering — automatically refresh
preamble when cache expires" reveals the author's cost model: the preamble is
immutable per session because any change to the request prefix invalidates
the provider's prompt cache for the whole session; refreshing is only cheap
once the cache has gone cold. The same economics apply to context management,
by inference (not yet upstream-verified behavior):

- Trim is cache-friendly only because it is idempotent: omission-store
  markers keep the trimmed request shape stable across requests, so the cache
  re-warms once and stays warm.
- Compaction is a full cache flush; it is cheapest when scheduled while the
  cache is already cold. The `session.step.ended` event's cache read/write
  counts (probe-verified) provide the signal: near-zero cache reads mean the
  prefix is cold.
- If core grows a cache-expiry tracker for preamble rendering, compaction
  scheduling should reuse it rather than maintaining a second tracker.

### Result short-circuit and tail exclusion rejected after live verification

The third exit above — short-circuiting host-initiated compactions by
setting `result`, and the related `keepTailTokens` tail exclusion — is
rejected. Live verification on OpenCode v2.0.22 (implementation runs
ses-impl-12 through ses-impl-41, dev plugin `jwitmann.vcc-brain-dev`)
showed the host replaces request-view history with exactly the summary
produced: the next request after a compaction carries a single user-role
message. Setting `result` therefore substitutes a content-free note for the
history (observed: the model could no longer recall pre-compaction facts,
while the note claimed the full history was kept), and excluding a tail
from the compaction request hides it from the summarizer and drops it from
view (observed: the sliced tail message never reappeared; the host keeps no
tail alongside the summary). The `recent` field on the stored compaction
row is post-compaction drift, not preservation. The `compaction` hook now
shapes the system prompt only and leaves messages intact; `keepTailTokens`
is removed from the configuration and `kept` from the compact receipt.
Compact receipts name their cause instead: the firing trigger, or `manual`
for host-initiated compactions. Two adjacent findings from the same runs:
dedup state hydrates from the session receipt log because sessions outlive
processes (a continued session in a new process otherwise refires
satisfied triggers), and post-run compactions race standalone server
teardown under `opencode run` (mid-run compactions complete reliably).

### Supplement plugin keeps the Brain dependency

If the feature branch does not land, the fallback is a companion plugin
installed alongside VCC Brain, not a standalone compactor. The
companion imports the same `packages/core/src/context/` logic through the
existing explicit subpaths, performs its own per-session Brain check and
fails closed, and owns the `context` hook, the `compaction` hook, the
terminal-run subscription, the `read_omitted` tool, and the receipt log. The
in-tree feature stays disabled wherever the companion runs, so exactly one
writer exists. A Brain-less variant is rejected for the reason above: lossy
summaries with nowhere to save durable knowledge first reintroduce the
fidelity problem the Brain prerequisite exists to prevent. Recorded as a
distribution fallback; behavior stays in the spec.

Import note: the fallback never triggered — the feature shipped in-tree.
Kept for the record.

### Cross-session recall calibration (2026-11-24)

Blind A4 re-run (seeded sampler, keywords-from-sample-only, mechanical scoring, DSH store): round 1 scored 12/20 top-5, round 2 (fixed sampler, fixed cap) 10/20 on a fresh sample. Diagnosis split the misses: two were BM25 burial (origin at depth 79 and 149, cut by the helper's hardcoded 50-row candidate cap — long turns lose length normalization), the rest were fair ranking losses (origin in-pool, outscored by same-project near-duplicate sessions) plus one sampler bug (JS tokenizer glued fragments across separators into a phantom keyword; fixed with a contiguity check). Retrieval (origin reachable) was 20/20; the shortfall is top-5 precision on synthetic colliding keywords, not reachability.

Candidate cap set to 500 from a benchmark, not judgment: latency flat 7–25ms at every LIMIT 50→5000 on the real 22k-turn corpus, so the value comes from coverage — 500 covers ~3x the worst observed burial (149). The naive raise deterministically crashed sandboxed runs (SQLITE_CANTOPEN: selecting wide `text` rows inside ORDER BY spills the sorter to temp files past ~50 wide rows), fixed via narrow-then-fetch (`SELECT rowid ... ORDER BY ... LIMIT`, point-fetch, JS re-sort; core keeps the single final ranking).

Adaptive fetching (widen-while-unstable loop) DECIDED not-now: it answers a latency problem the benchmark shows does not exist, and the stopping rule is heuristic machinery. Revisit triggers (either fires): worst observed burial depth exceeds 500 on re-measure, or query latency at 500 leaves the ~1s budget. Metric caveat: the blind protocol scores fair ranking ties as misses, so a sub-20/20 synthetic score alone is not a build signal — production reach-backs (≥1/20 sessions) govern.

### Tier-2 adapters are contribution-maintained (2026-11-25)

Kiro and Antigravity cut: no package ever shipped for either (Kiro was five Helper-owned files, Antigravity guides-only), npm shows no evidence of real users on any secondary adapter (all packages sit in the same ~430–495/month band with single-day bulk spikes — mirrors/crawlers, not humans), so the cut breaks crawlers, not people. Pi, Codex, and Claude Code stay published but re-badged Tier 2 (memory + setup commands — no deterministic compaction or cross-session recall; status UI varies, with only Pi keeping a footer); only OpenCode V2 and DeepSeek are Tier 1. Maintainer position: the lead does not run Pi/Codex/Claude and will not personally support them — Tier-2 survival depends on someone willing to own them. If no owner appears, the next step is archival, not silent bit-rot.

### Tool-call inputs are never trimmed (2026-11-30)

Trim redacted large `write`, `edit`, and `apply_patch` inputs and truncated long `bash` commands to placeholders on the assumption that hook mutations are transient — verified on OpenCode v2.0.22, where markers set in the hook never reappeared across nine invocations of one session. That verification did not survive contact with session persistence: on current host behavior the mutated request is written into session history as the record. Session `ses_dd99b76fdffekZI9778V4T9ux1` (2026-11-30) stores a `write` part whose input is literally `{"content":"[Omitted]"}` with `truncated:false` and a success result; the next turn, the agent copied the placeholder into a live `write` call, producing a 9-byte file with a success receipt. A placeholder in an executable field is a corruption payload the moment the host persists it, and no advisory text in a result part guards the path — the corruption happens when the agent reuses the input part without reading the result. The only safe fix is removal: trim replaces tool-result parts only (`packages/core/src/context/trim.ts`, commit `d5f61e0`), tool-call inputs pass through byte-intact, and the `<tool-input-omission-notice>` template is retired. Cost accepted: large file-writing inputs now resend in full; output omission (the real context saver) is untouched. Old `:input` payloads already in omission stores stay recoverable through `read_omitted` since the store is key-agnostic; they are simply never written again. Supersedes the transience premise in "Trim rewrites the request transiently" and "Hook mutations are transient" above; the design-repo `operator-context-management/docs/spec.md` still states the old contract and needs the same amendment.

### Omission mappings append-only, tombstone-aware retention, and total trim accounting (2026-12-23)

Decided for Phase 1 (`B-1` with configurable retention). Supersedes the internal index-cleanup choice in Oct 28 retention work ("pruning rewrites `index.jsonl` to surviving rows and drops dangling index entries"), while preserving the Oct 4 store layout (one plain-text payload file per ID, append-only JSONL index, session-scoped IDs) and the user-visible Oct 28 promise that notices keep their content IDs after pruning and `read_omitted` degrades gracefully on pruned payloads.

Reasons recorded explicitly:

- Re-trim churn was active, not hypothetical. OpenCode and Pi trim are per-request transforms over untrimmed host history, and `storeOmissions` builds `known` only from `index.jsonl` rows. Deleting a row while that tool result remained in outbound history made the next store mint a new `contentID` and rewrite already-emitted notice bytes mid-prompt (cache prefix bust on successive turns). On this machine session `ses_e7eaa04dfffe3Qzmum6fjqyt3Z` had over 1,220 allocated IDs cycled through eviction, with `index.jsonl` holding exactly 200 contiguous rows (`omitted-1221`..`omitted-1420`). The Oct 28 review premise that stale notices simply aged out and re-minting on re-trim was "inherent to any retention policy" does not hold under a 200-payload count cap.
- Two concrete code bugs in row-dropping prune are removed by construction rather than patched:
  - `pruneOmissions` read `index.jsonl`, awaited `stat`/`unlink` across all entries, then `writeFile`d its snapshot back — silently erasing any `appendFile` from a concurrent `storeOmissions` between the read and the rewrite while leaving its payload files on disk (which then re-minted fresh IDs).
  - `writeFile` truncated `index.jsonl` non-atomically. A crash-torn rewrite losing the highest-ID lines (or an empty index after full expiry) made `nextId = max surviving index suffix + 1` step backwards, and plain `writeFile` then overwrote still-live `omitted-NNN` payload files on disk while existing notices and `DEFAULT_RECOVERY_RULE` summary notices still named them — `readOmission` reads by filename without checking which key wrote it, so old handles would silently return wrong content.

Contract now enforced by core `store.ts`, `trim.ts`, `notices.ts`, `receipts.ts`:

- `index.jsonl` is strictly append-only for the life of the session store: `storeOmissions` only ever `appendFile`s new rows (one `appendFile` per batch); `pruneOmissions` never writes to `index.jsonl` and unlinks only filenames matching `/^omitted-\d+$/`. A missing payload file with an index row is a tombstone. `listOmissions` returns all recorded mappings including tombstones (it has no production callers outside `store.test.ts`).
- Payload files are created with `writeFile(..., { flag: "wx" })` (exclusive create) so no code path can ever overwrite an existing payload file; on `EEXIST` allocation advances to the next suffix. `nextId` starts above both max index suffix and max `omitted-NNN` filename suffix found via `readdir`, so even an externally damaged/emptied index with surviving payload files cannot step on live files and needs no separate counter file.
- Store and prune bodies serialize per `sessionRoot` through an in-process promise-chain mutex (`sessionChains` — no lock files, entries removed when settled). Payload writes still precede the single batch index `appendFile`, so a crash in between can only leave unindexed orphan payload files.
- `pruneOmissions(root, sessionID, policy, now, protectedIds)` keeps the `PruneResult` shape `{ removed, freedBytes, remaining }`, where `remaining` is live payload files on disk (never index rows) and `maxPayloads`/`maxBytes` count only live payload files (tombstone rows do not consume caps). Eviction order is ascending numeric content ID (allocation order, deterministic, immune to mtime touch). `protectedIds` are never evicted by any cap (adapters pass this call's fresh stored IDs so a batch's own notices are never born pointing at already-deleted files). `maxAgeMs: 0` clears all unprotected files even within the same millisecond. `maxPayloads`/`maxBytes` caps measure live files, so `maxPayloads: null` with count-only sweeps performs zero `stat` calls (`readdir` only).
- Resilience: per-file non-ENOENT `unlink` errors skip that file and continue the sweep rather than aborting it. Sized sweeps also unlink unindexed crash-orphan payload files older than 5 minutes (`ORPHAN_GRACE_MS` grace avoids racing an in-flight store between payload write and index append). Cross-session `sweepInactiveOmissions(root, { inactiveAgeMs, maxTotalBytes, excludedSessionIds }, now)` unlinks payload files only (never `index.jsonl`, never non-payload files, never follows symlinks), never unlinks files in `excludedSessionIds` under either age or byte cap (while still counting excluded sessions' bytes toward `maxTotalBytes`), measures inactivity from max(payload mtime, index mtime) before any unlink so its own unlink never refreshes inactivity, counts any files surviving failed unlinks toward `maxTotalBytes` and the byte-cap pool, enforces `maxTotalBytes` oldest-mtime-first across non-excluded sessions, and treats a missing `root` as a safe no-op.
- Default per-session policy `B-1`: `DEFAULT_RETENTION = { maxAgeMs: 30 days, maxPayloads: 2_000, maxBytes: 32 MiB }` (bytes primary governor, count raised from 200 to 2,000 as an inode guard, age a backstop), with cross-session global payload byte ceiling `512 MiB` (`DEFAULT_GLOBAL_OMISSION_MAX_BYTES`) and sweep intervals `OMISSION_FULL_SWEEP_INTERVAL_MS = 5 min` and `GLOBAL_OMISSION_SWEEP_INTERVAL_MS = 24 h` (pure `shouldRunOmissionSweep(lastSweepAt, now, intervalMs)` helper, no timers). Adapters expose config overrides (`omissionRetentionDays`, `omissionMaxBytes`, `omissionMaxPayloads` — `null` disables that dimension, positive numbers required otherwise, `0` rejected in config so config `0` never collides with manual prune's `0` = clear-all). OpenCode enforces cross-session sweeps because its store root is shared (`~/.vcc-brain/state/omitted/<sessionID>`); Pi does not run cross-session sweeps because Pi's omission root is already per-session (`<sessionDir>/vcc-brain/omitted/<sessionID>`).
- `readOmission` return signature is unchanged (`string | null` on missing file). New `hasOmissionMapping(root, sessionID, contentID)` (called only on `read_omitted` misses) distinguishes pruned tombstones (`prunedOmissionMessage`) from never-stored/foreign IDs (`missingOmissionMessage`, text `"No omitted content found for Content ID: ..."` unchanged on OpenCode). Both strings live in `context/notices.ts` so OpenCode and Pi cannot diverge. Notice template `outputOmissionNotice` is byte-identical to before, so upgrading alone causes no prompt-cache invalidation.
- Trim accounting and limits in `trim.ts` and `receipts.ts`: `TrimBatch` gains `measure(ids)` returning `{ removedTokens, omissionCount }` over **every** part `build(ids)` actually replaces (`stored` parts with a resolved ID plus `direct` parts like `todowrite`/`skill`, whose original output tokens are precomputed in the single walk and whose notice tokens are counted from notice text), so `removed`/`omissions` in trim receipts mean total reduction and replaced part count on this outbound request rather than fresh-only counts. `TrimReceipt` JSON fields are unchanged; comments now state `tokens` = pre-trim context estimate, `removed` = total tokens removed on this request, `omissions` = replaced parts in this request. Pi hydration previously used `receipt.tokens !== receipt.removed` to separate pre-change reduction-shaped receipts from post-change estimate-shaped receipts; Pi adapter change in Phase 1 makes `tokens` always the pre-trim estimate and switches hydration to unconditionally seed `fired[receipt.trigger] = receipt.tokens` for trim receipts (superseding that equality heuristic — old-shape logs may seed one extra harmless fire rather than silently fail to deduplicate). Also exports `exceedsTrimLimit` and `DEFAULT_OUTPUT_TRIM_LIMIT` (128 words / 1024 chars) for Pi's size floor in trim coexistence.

### Calibrated ratio estimator, trim commit rule, and host transience reconciliation (2026-12-23)

Decided for Phase 2 (`OpenCode calibrated context estimator and decision/receipt/hydration parity`). Three corrections, each with reasons; older entries above remain unedited per append-only rule.

- Host transience and `keep` config reconciliation:
  - The bare claim in "Double compaction is coordinated, not prevented" (line 244) that OpenCode V2 hook mutations are `transient` and trim shrinks only the outgoing request while durable history stays full-size is qualified by host version, as is the converse claim in the `d5f61e0` rationale that mutated hook requests are always written into session history as the record. Both were observed on different host builds: v2.0.22 probes and current host source (`session/model-request.ts:498-565`) build `ai.request` from hook `messages` without persisting content replacements, whereas 2026-11-30 builds persisted mutated requests into session history. Current contract: tool-result omission notices are per-request replacements that must reapply on every over-threshold request (relying on persisted omission mappings for stable `contentID`s). The no-tool-input-trimming rule is deliberately not relaxed on non-persisting hosts: executable input placeholders corrupted live sessions under 2026-11-30 persistence (`[Omitted]` write input replayed into a 9-byte file), and inputs are never trimmed under any host version.
  - Line 250's `keep.tokens` reference inside the host `compaction` config block (`keep.tokens`, `buffer`) is superseded by `keep: <number>` in current OpenCode compaction config.
- Ratio-calibrated context estimator replaces positional prefix anchor (`tokens.ts`, `runtime.ts`, `context.ts`, `events.ts`):
  - Why the positional anchor failed: OpenCode hook trims change only the outgoing request. `session.step.ended` reports provider tokens (`input + cacheRead + cacheWrite`) of that trimmed outbound request, but the old estimator treated `anchoredTokens` as the cost of the first `lastMessageCount` messages of untrimmed `event.messages` and counted only `slice(anchoredMessageCount)`. The next turn's untrimmed history was therefore estimated near the post-trim size (~11,192 instead of ~60,132 local tokens in replay), undercounting pre-trim pressure so over-threshold requests skipped `trimRequest` (Defect 3 in coexistence where `forwardCompactionRequest` also drops pressure compaction). Separately, post-trim estimate subtracted unscaled local `removedTokens` directly from a provider-scaled estimate.
  - New contract: `ContextEstimator` = `{ providerTotalTokens: number | null, outboundLocalTokens: number | null }` (no positional `anchoredMessageCount`). `anchorEstimator(providerTotalTokens, outboundLocalTokens)` requires finite non-negative `providerTotalTokens` and finite positive `outboundLocalTokens`, else `EMPTY_ESTIMATOR` (null fields). Scale is `providerTotalTokens / outboundLocalTokens` clamped to `ESTIMATOR_SCALE_MIN = 0.5` and `ESTIMATOR_SCALE_MAX = 4.0` (else `1`). `scaleTokens` scales whole local counts; `estimateContextTokens` = `scaleTokens(estimator, countRequestMessagesTokens(messages))`; `estimatePostTrimTokens` = `scaleTokens(estimator, max(0, untrimmedLocal - replacedTokens))`. `context.ts` tokenizes untrimmed `event.messages` once per pass (`untrimmedLocalTokens`), sets `lastEstimate` = calibrated pre-trim estimate, and sets `session.lastOutboundLocalTokens = max(0, untrimmedLocal - removedTokens)` on over-threshold passes or `untrimmedLocal` below threshold (guarded by `isContextStale` after `ensureSessionHydrated` and after `resolveWindowTokens`; `compaction.ts` also guards after `failureBackoffClear` before `pendingCauses`/`preambleRefreshPending`/receipts so a superseded generation cannot consume the live generation's pending causes or anchors). In refresh-only mode `lastOutboundLocalTokens` stays `null` so scale stays 1 (local-count floor estimate) deliberately rather than adding a per-request tokenizer pass to `refresh.ts`, which already only tokenizes on fingerprint-moved cold-cache requests; the write-only `lastMessageCount` field and its obsolete double-count test are removed. `events.ts` `handleStepEnded` calls `anchorEstimator(tokens.input + tokens.cacheRead + tokens.cacheWrite, session.lastOutboundLocalTokens)` (`lastOutboundLocalTokens` backfilled to `null` on pinned `globalThis` runtimes, and scale guards `typeof`/`Number.isFinite` so legacy estimator objects scale at `1`). Pi and DSH do not import these estimator functions and are unaffected.
- Effect-gated trim receipt/dedup commit and non-manual compact `summarized` parity:
  - Why: previously `session.triggerState = decision.state` and a `kind: "trim"` receipt were committed on every over-threshold fire even when nothing was replaced and no compaction was forwarded (or compaction was dropped by stand-down/backoff). A zero-effect pass then consumed `dedupDeltaTokens` dedup and wrote receipts that could disagree with subsequent passes; in backstop, a later non-manual `compact` receipt's compaction-time `summarized` overwrote hydrated `fired[trigger]` with a different number than live `fired`.
  - New contract: trim replacements still apply in place before trigger evaluation on every over-threshold request. After pure `evaluateTrigger` (returning when `fire` is `null` or `"task-complete"`), compute `compactionForwarded = deps.requestCompaction(sessionID, fired)` only when `exceedsThresholds(estimateAfterTrim, ...)` and `!shouldSuppressCompactionRequest(session, estimateAfterTrim, ...)` (backoff uses `estimateAfterTrim`). Commit `session.triggerState = decision.state` and write one `trim` receipt (`tokens = estimatedTokens`, total `removed`/`omissions`) iff `trimResult.omissionCount > 0 || compactionForwarded`, after an `isContextStale` check; otherwise return leaving `triggerState` unchanged and writing nothing. `requestCompaction` now returns `boolean` through `index.ts` (`false` on stale generation or `!forwardCompactionRequest(isShapingActive(), cause)`; `forwardCompactionRequest` itself is unchanged: `shapingActive || cause === "task-complete"`) and `requestSessionCompaction` (`false` when `session.compact` is missing or an unexpired `pendingCauses` entry exists; otherwise records `pendingCauses`, calls `session.compact`, returns `true`). In backstop `compaction.ts` (until Phase 3A), non-`"manual"` `CompactReceipt.summarized` writes `max(0, session.triggerState.fired[cause] ?? session.lastEstimate ?? estimatedTokens)` (keyed by `cause` from the committed stamp, not `session.lastEstimate` which also changes on non-committing passes) so the later `compact` line replays `fired[cause]` to the exact live value, while `manual` `summarized` and `compileCompaction`'s shrink input keep the calibrated compaction-time untrimmed `estimateContextTokens(session.estimator, event.messages)`.

### OpenCode backstop compaction drops the local VCC override and snapshot recall stack (2026-12-23)

Decided 2026-12-23 (Phase 3A), carrying out the user's explicit decision made on 2026-12-23 and repeating the request the user first made roughly two to three weeks earlier (`context-optimization-review.md` 2026-12-21 review: local OpenCode backstop compiler/snapshot stack is a strict liability next to `opencode-vcc-compaction`). Pi keeps its own override until Phase 3B decides and removes it; DSH never had an adapter-side compiler override (`dsh-compaction-vcc` is an external host backend). Core `compiler.ts`, `recall.ts`, and `search.ts` stay untouched for harnesses and callers that still use them.

- Strategy — coexistence-primary with a prompt-only backstop on OpenCode:
  - Two local compiler stacks diverged in practice: Brain's in-tree port lagged the external engine (`9d18d6a` regression — later local port fixes did not track `opencode-vcc-compaction` releases; live checkpoints showed `debug-2` vs `debug-7` compiler revision drift between ports built from the same upstream). Maintaining a second checkpoint format, second `(seq N)` semantics, and a second snapshot store in the adapter duplicates the external engine's core value while risking wrong recall tool calls and stale summaries.
  - On OpenCode Brain now never sets `event.result` on the compaction hook, never writes `context-snapshot` files, and never registers `vcc-brain-recall` or `vcc-brain-search` in any mode. Backstop compaction is shaped host summarization only: `buildCompactionPrompt` (`<compaction-instructions>` with Brain paths and `DEFAULT_RECOVERY_RULE` naming `vcc-brain-read_omitted`) plus consumed `<task-anchor>` view on `event.system`, one `CompactReceipt` with `engine: "shaped"` and `summaryTokens: null` (keeping Phase 2's non-manual `summarized` formula `session.triggerState.fired[cause] ?? session.lastEstimate ?? estimatedTokens` so non-manual shaped compactions still replay `fired[cause]` identically on hydration). Deleted `packages/opencode-v2/src/compaction-compiler.ts` (+ test) and `compaction-snapshot.ts` (+ test). Retained on backstop: TRIM + `vcc-brain-read_omitted` / `vcc-brain-prune`, ratio/hard-cap trigger requests, `compactOnComplete` (`task-complete`), `vcc-brain-anchor`, cross-session `vcc-brain-search-sessions` / `vcc-brain-recall-session`. `SHAPING_TOOL_NAMES` is now `["vcc-brain-anchor"]`; `ContextManagementDeps.isShapingActive` and `SessionRuntime.snapshotSeen` are removed (`ContextManagementDeps.isShapingActive` was only used for snapshot maintenance on `context.ts`; outer `index.ts` closures `isShapingActive`/`isActive` still gate `forwardCompactionRequest` and compaction-hook `isCurrent`), while `CompactionHookDeps.redactPolicy` is kept with a real consumer (scrubbing `anchorView` into `<compaction-instructions>`). Under stand-down the compaction hook (`isCurrent: isActive`) does not run, so `compactOnComplete` compactions execute as host `manual` compactions shaped by VCC without Brain prompt-shaping or Brain compact receipts; `compactOnComplete` and TRIM stay on explicitly.
- Privacy redaction strengthened on prompt shaping, not removed: `redactPolicy` on `CompactionHookDeps` lost its old call site `resolveVccCompilerConfig(deps.redactPolicy)` when the compiler override was deleted, so review flagged `anchorView` free text (`task_id`, `plan_paths`, checklist `done`/`current`/`next`, `working_tree`, `mid_through`) pushed into `<compaction-instructions>` unscrubbed on every backstop compaction (whereas `preamble.ts` already scrubs the rendered anchor resume section via `scrubText` because anchor fields are operator/agent free text). `CompactionHookDeps.redactPolicy` is therefore kept with a real consumer: `compaction.ts` scrubs `anchorView` with fail-closed `scrubToolContent(anchorView, deps.redactPolicy)` before `buildCompactionPrompt` (fixed refusal text inside prompt on detector failure). All other redaction surfaces (`effectiveRedactPolicy` resolution, core redact modules, preamble, refresh/brain-updates, `vcc-brain-read_omitted`, cross-session tools) are untouched.
- `opencode-vcc-port` is never a valid identifier — root cause and binding user rule (2026-12-23):
  - User rule, verbatim: `"opencode-vcc-port" is not valid and should NEVER be supported... it's the folder name, not the project/plugin name`. User confirmed it is a folder on their own machine specifically.
  - Root cause verified from git history of both repos: the engine repo renamed package to `opencode-vcc-compaction` on 2026-11-19 (`4079e0b`) and exported `id: "opencode-vcc-compaction"` from 2026-11-19 (`9d751c9`); `git log -S "opencode-vcc-port" -- index.ts package.json` in that repo is empty — the string never appeared in package manifest or plugin `id`. Brain commit `2481ed9` (2026-11-27, `feat(opencode-v2): one compaction provider per session`) created `provider-detect.ts` with `EXTERNAL_ENGINE_SEGMENT = "opencode-vcc-port"` and comment `// Local directory name (and plugin id)`, assuming without checking `index.ts` or `package.json` that the local checkout directory `~/opencode-vcc-port` equaled `plugin.id`. Self-confirming mock fixtures in `provider-detect.test.ts` and `index.test.ts` written in the same commit encoded the same wrong assumption; on the developer's machine `source.path` happened to contain `/opencode-vcc-port` and tool names `vcc_recall`/`vcc_search` later matched, masking that `plugin.id === "opencode-vcc-port"` never matched a real plugin.
  - The plan's original Phase 3A item 7 (recognize `opencode-vcc-compaction` *alongside* `opencode-vcc-port`) would have kept legitimizing that false identity. Superseded by this entry and implemented rule: `provider-detect.ts` performs **zero `source.path` or folder-segment matching**. Plugin signal matches only `plugin.id === "opencode-vcc-compaction"` (exact exported plugin `id`, which also detects a local checkout sitting in a folder named `opencode-vcc-port` or any other name) or `source.type === "package"` with `source.target === "opencode-vcc-compaction"` or `source.target.startsWith("opencode-vcc-compaction@")` (SDK `PluginSource` package target — exact package name or name-plus-`@version`, never a loose prefix like `opencode-vcc-compaction-fork`). Tool signal keeps `EXTERNAL_RECALL_TOOL_NAMES` (`vcc-recall`, `vcc-search`, `vcc_recall`, `vcc_search`) unchanged. Tests explicitly assert `opencode-vcc-port` `id`, local paths containing `opencode-vcc-port`, local paths containing `opencode-vcc-compaction` without matching `id`/`target`, and `opencode-vcc-compaction-fork` all return `null`. The `opencode-vcc-port` detection constant, `Local directory name` claim, and comment/label references in `provider-detect.ts` and `docs/harnesses/opencode-v2.md` were removed (`tool.ts` label went away with deleted `registerRecallTool`); historical provenance comments for ported core `compiler.ts` and point-in-time review files are left as history. The developer's on-disk directory `~/opencode-vcc-port` and local `opencode.jsonc` path were not moved or edited.
- Companion hardening found in review: `provider-detect.ts` skips `plugin.state.status === "failed"` entries so a broken configured-but-failed plugin does not trigger stand-down to an engine that never loaded; `vcc-brain-search-sessions` / `vcc-brain-recall-session` descriptions in `tool.ts` no longer tell models to call deleted `vcc-brain-search`/`vcc-brain-recall` for the current conversation (now point to `vcc-brain-read_omitted` or owning engine's tools, with regression test); and `read_omitted`'s description no longer mentions compaction or "the snapshot" on OpenCode.
