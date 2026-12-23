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

### Pi removes local VCC compaction override and adopts safe idle triggers (2026-12-23)

Decided 2026-12-23 for Phase 3B (Pi), executing the user's explicit directive that OpenCode and Pi must not ship Brain's own local `vcc` override stack (carrying out the remove decision; Pi here, OpenCode in Phase 3A `81c6986`, DSH never had an adapter-side compiler override). Pi in backstop becomes TRIM + omission recovery + branch-history recall/search + safe post-settle prompt-shaped compaction triggers; `pi-tuck` coexistence keeps TRIM and `compactOnComplete` on per locked requirement while `pi-tuck` owns cuts, pressure, and checkpoint recall. Core `compiler.ts`, `recall.ts`, and `search.ts` remain untouched; only Pi-local override compiler/writer entry points were removed (`compilePiCompaction`, `resolvePiCompilerConfig`, `DEFAULT_VCC_*`, `PI_RECALL_GUIDE` in `packages/pi/src/compaction-compiler.ts`; writer functions `buildPiCheckpointMapping`, `rememberPiCheckpointMapping`, `appendPiCheckpointMapping` and private `writePiCheckpointStore`/`branchMessageForMapping` in `checkpoint-map.ts` — legacy mapping readers and projection helpers kept so `recall-snapshot.ts` and `buildPiRecallSpace` work unchanged and legacy on-disk map files remain readable). Pre-check on branch-walk recall: `context-handler.ts` `recallSpaceForTool` + `buildPiRecallSpace` read the same space builder for `vcc-brain-search` and `vcc-brain-recall`; with zero new mapping files, `store` is null/empty on new sessions and `buildPiRecallSpace` takes its existing pure branch-walk path, verified green by all preserved reader and recall-space tests in `checkpoint-map.test.ts` (run green both before and after writer removal, without the deleted writer tests).

- Zero `session_before_compact` handlers on Pi: `registerPiCompactionShaping` renamed `registerPiCompactionLifecycle` registering only `session_compact` and `session_compact_failed`. Why: Pi's `SessionBeforeCompactResult` (verified in `@earendil-works/pi-coding-agent` 0.85.1 `types.d.ts:857–860`) allows only `{ cancel?, compaction? }` — there is no `customInstructions` override on `session_before_compact` results (the `result?.customInstructions` code at `agent-session.js:2524` belongs to `navigateTree`/`session_before_tree`, not compaction). Backstop shaping therefore rides `ctx.compact({ customInstructions: buildPiTriggerInstructions() })`, which `AgentSession.compact(customInstructions)` passes into `_runDefaultCompaction(..., customInstructions, ...)` (`agent-session.js:1529`). Under `pi-tuck` coexistence Brain requests `ctx.compact` without custom instructions because `pi-tuck`'s `session_before_compact` handler (`pi-tuck/dist/src/compaction.js:855–905`) ignores instruction text on `manual` reason, runs its own `chooseCut` planner, prints an `/compact ignores the text` info toast on non-empty instructions, and may cancel with `{ cancel: true }` when its gate declines — so sending instructions in coexistence would be misleading and noisy. `pi-tuck` cancelled gates surface as `session_compact_failed` (`aborted: true`); Brain deletes the pending request on every `session_compact_failed` but records failure cooldown backoff only when `event.aborted` is false (`pi-tuck` classifies gate refusals as plain cancels, never failures — `pi-tuck/dist/src/compaction.js:901–902,1742–1745`; user Escape aborts likewise are not failures, and same-estimate retrying is already bounded by `triggerState.fired` stamped at dispatch plus dedup delta). Brain also passes `onError` on `ctx.compact` (Pi's `ctx.compact` wrapper at `agent-session.js:2076–2087` only calls `options?.onError?.(err)` on rejection and never shows a toast itself) because `AgentSession.compact` runs `await this.abort()` at `agent-session.js:1475` BEFORE its `try` (`:1479`), so an `abort()` rejection would otherwise emit neither `session_compact_failed` nor clear `pending`. `onError` rolls back `pending` and restores the pre-dispatch `triggerState` only when `pendingCompactionRequests.get(sessionID)` is still the exact request object committed at dispatch; normal failures emit `session_compact_failed` and delete `pending` inside `compact()`'s catch (`agent-session.js:1583–1590`, inside `try` `:1479`) before rethrowing, so `onError` then no-ops and leaves failure backoff and receipts untouched.
- Receipt attribution, `pendingCompactionRequests` TTL, and hydration parity:
  - Fields on `PiSessionRuntime` (initialized in factory, `.clear()` on full reset, `.delete(sessionID)` on per-session release): `pendingCompactionRequests: Map<sessionID, { cause, estimate, shapedInstructions, at }>` (`PENDING_REQUEST_TTL_MS = 10 * 60 * 1000`), `lastCompactionAtBySession`, `runEndedAtBySession`, plus scalar `piTuckPresent: boolean | null` (process-level memo, set to `null` on full reset only). `verbatimSummaries` removed.
  - `session_compact` bookkeeping (`lastCompactionAtBySession` timestamp, pending read+delete, `clearPiCompactionFailure`) runs before the `!config.enabled` early return so disable flaps never inherit stale bookkeeping; disabled or Brain-unavailable sessions write no trim/compact receipts as before.
  - Matched Brain dispatch = `pending !== null` (TTL-valid `pendingCompactionRequests` entry). Deliberately **not** `pending !== null && !fromExtension` (plan line 240 refined by source verification): when `pi-tuck` supplies `{ compaction }` for a `ctx.compact` call that Brain dispatched, Pi sets `fromExtension = true` (`agent-session.js:1505–1509`) — requiring `!fromExtension` would mislabel Brain's coexistence `compactOnComplete` as `trigger: "manual"` and break restart hydration of live `fired["task-complete"]`. Instead: `engine` = `"shaped"` iff `pending?.shapedInstructions === true && !fromExtension` else `"unknown"` (`pi-tuck` cut bodies or host default summaries without Brain instructions are never mislabeled; Pi never emits `"vcc"` after 3B); `trigger` and `summarized` on matched Brain dispatch = `pending.cause` and `pending.estimate` (exact `usage.tokens` stamped in live `triggerState.fired[cause]` by `runPiIdleCompactionDispatch`); unmatched cuts (host `threshold`/`overflow`/`manual`, `pi-tuck` autonomous cuts, expired pending entries) get `trigger: "manual"` and `summarized = max(0, tokensBefore ?? 0)`. Because `ensurePiSessionHydrated` (`session-runtime.ts`) seeds `fired` only from non-`"manual"` compact receipts (`receipt.summarized`), `manual` non-Brain receipts never stamp hydrated `fired` — fixing the pre-existing mismatch where host `threshold` compactions produced `trigger: "ratio"` receipts that seeded `fired.ratio` on restart although live `fired.ratio` was never stamped. `summaryTokens` is estimated from persisted `entry.summary` via `estimateEntryTokens` (`> 0` tokens) or `null` if empty. Fail-safe direction if user disables `contextManagement` mid-compaction: live `fired` was stamped, receipt skipped → at most one extra evaluation after restart (never over-suppression).
- `pi-tuck` detection (user best-method rule: real declared identities/capabilities, never folder names):
  - `isPiTuckPresent(pi, homeDir)` in `context-handler.ts` (shared home for `piAgentDir` — avoids circular imports): checks `pi.getAllTools()` for `tool.name === "tuck_recall"` or `sourceInfo` matching `origin === "package"` and package source `pi-tuck` / `npm:pi-tuck` (exact, or `pi-tuck@...` / `npm:pi-tuck@...` prefix); checks `pi.getCommands()` for `command.name === "tuck"` / `"tuck-incident"` (or package `sourceInfo.source`); finally checks `pi-tuck.json` existence at `join(piAgentDir(homeDir ?? homedir()), "pi-tuck.json")` as supplementary fallback. `sourceInfo.path` local paths are never matched (a local checkout directory named `pi-tuck` with `source: "local"` returns `false`; `npm:pi-tuck-extra` returns `false`). Old `isPiTuckPresent(homeDir)` (sole `pi-tuck.json` file check in `compaction-shaping.ts`) deleted. `resolvePiTuckPresent(runtime, pi, homeDir)` memoizes in `runtime.piTuckPresent` and is only called inside event handlers (never at factory top level), with `try/catch` around host queries for stale context safety.
- Active tool loadout holster (`syncPiSessionRecallToolActivity`):
  - All three (`vcc-brain-read_omitted`, `vcc-brain-recall`, `vcc-brain-search`) stay registered via `pi.registerTool` in `registerPiContextManagement(pi, runtime)` (`runtime` param added) so `getAllTools()` lists them. When `piTuckPresent` is true, filter only `vcc-brain-recall` and `vcc-brain-search` out of `pi.getActiveTools()` and call `pi.setActiveTools(next)` only if length changed (never adds tools; never re-enables user-disabled tools; never touches loadout in backstop). Commutes with `pi-tuck` `historyToolNames` verified directly in `~/.pi/agent/npm/node_modules/pi-tuck/dist/src/history-tools.js`: `historyToolNames` only adds or removes `tuck_recall` and preserves all other names and order in `current`. Applied on `session_start` and inside `index.ts` `runTrim()` (both `context` trim branches). Updated `vcc-brain-recall` and `vcc-brain-search` descriptions to remove `"stay stable across compactions"` / `"Works across compactions"` and state `(seq N)` positions from `vcc-brain-search` over current branch history and `checkpoint` ordinals counting compaction summaries on this branch (`branchCheckpointSummaries` oldest-first verified). `namespaces.test.ts` updated: asserts exact full registered event list and explicit negatives for all four `session_before_*` last-wins events (`runner.js` `isSessionBeforeEvent` restricts result/cancel accumulation to `session_before_switch`/`fork`/`compact`/`tree`) plus `before_provider_request`, `turn_end`, `agent_before_settle`, `input`, and `tuck`/`tuck-incident`/`tuck_recall` names; allows shared non-last-wins `context`, `session_compact`, `session_compact_failed`, `agent_end`, `agent_settled`, `session_start`, `session_shutdown`.
- Safe idle triggers (`triggers.ts`):
  - Why never in `turn_end`/`agent_end`/`agent_before_settle`: Pi's `ctx.compact` calls `AgentSession.compact()` which immediately `await this.abort()` (`agent-session.js:1474–1475`), aborting a live agent run if called before settle, and `AgentSettledEvent` timing (`_emitAgentSettled` at `agent-session.js:347–354`) sets `_isAgentRunActive = false` before emitting `agent_settled` after `_handlePostAgentRun()` auto-compactions (`:775–787`). Hence `turn_end` unregistered, `agent_end` only records `runEndedAtBySession`, `agent_settled` skips `aborted === true` (defensive optional check; Pi 0.85.1 event has only `type`) and non-idle contexts.
  - Backstop pressure + `compactOnComplete` (`pressure.fire !== null ? pressure : complete` branch pick — pressure wins ties, only `decision.state` committed on dispatch; pure `evaluateTrigger` never mutates input state) vs `pi-tuck` `task-complete` only (`request` pressure stands down — `pi-tuck` has its own `turn_end`/`agent_before_settle` cut planner and `active()` state). Suppression (`piShouldSuppressCompactionRequest`) returns before stamping `triggerState`.
  - Post-settle `setTimeout(..., 0)` (no `.unref()`) runs synchronous `runPiIdleCompactionDispatch` so no microtask/await can intervene between the idle check and `context.compact`: guards generation (`args.generation !== runtime.epoch`), `isIdle()` and `hasPendingMessages()` in `try/catch`, duplicate-cut guard (`runEndedAt > 0 && lastCompactionAtBySession >= runEndedAt` — skips Brain trigger if `pi-tuck` `agent_before_settle` cut or host threshold cut already compacted at run end), and `isPiBrainAvailable`; then `context.compact({ customInstructions, onError })` in `try/catch` and commits `pendingCompactionRequests` (the exact `pendingRequest` object referenced by `onError`) and `triggerState` only after `context.compact` does not throw synchronously; `onError` identity-matches still-unconsumed `pending` to roll back both without failure backoff on pre-`try` `abort()` rejections, and no-ops once `session_compact`/`session_compact_failed` consumed `pending`. Unit-tested directly via `runPiIdleCompactionDispatch` (deterministic `now`, no timers) and through `agent_settled` with Vitest fake timers.
- TRIM coexistence size floor and verified `pi-tuck` clip markers:
  - `planPiTrim` filters candidates on `exceedsTrimLimit(text, DEFAULT_OUTPUT_TRIM_LIMIT)` (`{ words: 128, chars: 1024 }` shared from core `trim.ts` — exceeds either words or chars qualifies) and skips tool results carrying `pi-tuck` clip markers. Plan specified `!text.includes("tuck_recall")`; source inspection of `pi-tuck` `dist/src/clip.js` `clipText` (lines 10–17) showed two emitted forms: available locator notices containing both `[pi-tuck:` and `tuck_recall ${JSON.stringify(...)}`, and source-unavailable notices containing `[pi-tuck: ... omitted; source {json}]` with no `tuck_recall` word. Filter therefore skips `text.includes("[pi-tuck:") || text.includes("tuck_recall {")` — covers both real `pi-tuck` clip forms and avoids false-positive-skipping ordinary source files that merely mention `tuck_recall` in prose (test covers that over-skip guard). `keepRecentTurns` applied after filtering over remaining candidates so tiny/locator outputs never consume keep budget. Keys remain `pi:<toolCallId>:output` (position-independent from Phase 1), retention and unreceipted-debt receipt gating from Phase 1 unchanged, and `maybeTrimPiContext` TRIM stays on in coexistence whenever over threshold.
- Pre-commit review refinements folded in (3-reviewer battery): fixed model-facing `hasUnmappedVccCheckpoint` refusal strings that still told the model to `"Trigger a fresh compaction to install a mapping"` — no writer exists post-3B and an unmapped `(firstKeptEntryId, summary)` legacy cut stays uncovered on the append-only branch, so refusal texts now point to paths that actually remain servable (`type: "checkpoint"` ordinals resolved before the refusal gate, `vcc-brain-read_omitted` for omission handles, cross-session `vcc-brain-search-sessions`/`vcc-brain-recall-session` over raw session logs); fixed docs that named OpenCode-only `vcc-brain-prune` on Pi (Pi prunes via automatic retention sweeps); corrected `markPiRefreshPending` doc scope (`contextManagement.enabled` + Brain gates) and duplicate-cut doc mechanism (both `session_compact` timestamps and `getContextUsage().tokens === null` post-cut guard); added tests proving `aborted: true` deletes `pending` without backoff, non-abort failure still records backoff, `onError` before lifecycle event rolls back `pending`/`triggerState` without backoff, and `onError` after `session_compact_failed` preserves failure backoff.

### DSH task-complete compacts at idle via compactNow and stands down VCC pressure (2026-12-23)

- Scope and already-landed row-id item: Phase 3C item 1 (`tool-recall` → `vcc-brain-tool-recall` loader row rename and helper `RECALL_TOOL_NAMES` membership) had already landed earlier on `main` in `af093b8` (`fix(deepseek): namespace recall bundle row id to avoid collision`) with `package.test.ts` collision tests and `deepseek/implementation.md` row-id updates. Re-verified non-mutatingly on this machine via `dsh --profile dsh-tui --dump-config` (exit 0, 943 lines; 133 root loader rows; `Object.fromEntries(rows.map(r => [r.id, r]))` `Group.update` survivor simulation retains both `{ id: "vcc-brain-tool-recall", name: "@jwitmann/vcc-brain-deepseek/tool" }` and `{ id: "tool-recall", name: "dsh-compaction-vcc/tool" }`, with no bare `tool-recall` row pointing at Brain's tool module). Did not touch `~/.dsh/profiles/dsh-tui/cordis.patch.yml`, helper files, or `cordis.patch.yml`. Phase 3C therefore lands only items 2–5.
- Environment and verified ground truth: DSH `0.3.0-rc.2` (`dsh --version`), workspace peer versions `0.3.0-rc.2`, installed `dsh-compaction-vcc@2.0.0` at `~/.dsh/profiles/dsh-tui/node_modules/dsh-compaction-vcc` (direct install layout, not alias). On DSH 0.3.0 preset-based mounting, each preset's `compaction` group isolates `compaction` and `toolResultPruner` (`isolate: { compaction: true }`): user's live `dsh-tui` profile rewrites preset `standard` via `- id: preset-standard` pointing its compaction row `id: compaction-basic` at the installed `dsh-compaction-vcc` entry URL, with `command-compact` inside that same isolate group (`inject = ["commands", "compaction"]` in `dsh-command-compact`), while Brain's plugin row lives on the root plane. Root and agent `ctx.get("compaction")` therefore miss the isolate-realm engine even though `/compact` works.
- Best verified isolate service resolution and detection (user rule: declared plugin/package identity, never paths): rather than private `ctx.reflect.store` symbol walks or `package.json` folder walks, `compactionForAgent` in `packages/deepseek/src/index.ts` resolves per attempt through cached agent service, live `agent.ctx.get("compaction")`, then **official public host service `agentPresets.serviceFor(agent, "compaction")`** (verified public method on `AgentPresetRegistry` in `@deepseek-ai/dsh-agent-preset-registry` `lib/types/index.d.ts:132` and `lib/index.js:808`: doc contract `"Read a service supplied inside an Agent's isolated preset group"` — calls `generationFor(agent.ctx)?.mount` and `serviceForMount(this.owner, mount, name)`), then root `inject(["compaction"])` capture. Both `context.get("agentPresets")` and `registry.serviceFor` receivers are kept bound (`.call(context, ...)` and `Reflect.apply(serviceFor, registry, ...)`); structural shape checks only (`isCompactionServiceLike`), zero new package dependencies. Backend ownership detection combines (a) `isDshVccCompactionService(service)` checking `service.constructor.SETTINGS_NAMESPACE === "compaction-vcc"` (public `static SETTINGS_NAMESPACE` literal on `InstantCompactionEngine`, `dsh-compaction-vcc` `src/index.js:524`, typed function-or-object `serviceConstructor` check (`serviceConstructor !== null` included — `typeof null === "object"` would otherwise crash on `{ constructor: null }`, caught by both self-review rounds and `code-reviewer`/`style-enforcer`) — avoided plan's `isRecord` which rejects class constructors with `typeof === "function"`) checked on `agent/pre-step` and at enforcement (total predicate: `serviceConstructor !== null` plus `try/catch` returning `false` on throwing getters/Proxies, and `agent/pre-step` wraps its detection block in `try/catch` so it never rejects the step waterfall), with (b) `compaction/summary` `provider === "dsh-compaction-vcc"` (`COMPILER_PROVIDER` constant at `src/index.js:73,859`). Either latches sticky per-session `session.vccBackendSeen = true` (`SessionRuntime`, default `false` in factory and legacy normalization). Zero module paths, `file://` URLs, folder names, or profile patch files are read for detection.
- Trigger sets and backstop/coexistence split: `handleTurnEnd` computes `vccBackend = session.vccBackendSeen || session.lastCompactionSource?.provider === "dsh-compaction-vcc"`. Under `vccBackend` true, it calls `evaluateTrigger` only for `"task-complete"` (never for `"request"`, so pressure `fired` state is not stamped and `ratio`/`hard-cap` stash never happens); `dsh-compaction-vcc`'s own `agent/pre-step` auto pressure and overflow recovery own pressure cuts under backend `auto` config (documented explicitly for users who set backend `auto: false` — Brain's pressure also stands down while `task-complete` `compactNow` bypasses `auto` and `thresholdRatio`). Under `vccBackend` false (backstop `compaction-basic` or undetected), existing `request` then `task-complete` evaluation over one `triggerState` with `request` tie-break is unchanged (backstop `request` documented as additional `compactIfNeeded` intent alongside backend `auto`).
- Enforcement delivery and async fan-out chain: `maybeEnforceCompaction` options become `{ readonly isIdleCaller: boolean }` (replacing `allowCommandFallback`). `task-complete` from `isIdleCaller: false` returns `false` immediately after TTL/suppression gates without touching `compactionInFlight`, `compactIfNeeded`, `compactNow`, commands, or stash. Idle `agent/status` handler resolves `sessionId` via `readSessionId(update.agent)`, awaits `session.triggerStashInFlight` if non-null before loading effective config, then calls `maybeEnforceCompaction(..., { isIdleCaller: true })` with `new AbortController().signal`. `events.ts` `session/event` listener synchronously sets `state.triggerStashInFlight` to a `.catch(() => undefined).finally(...)` chain (clears only when `state.triggerStashInFlight === tracked`) for `turn/end` events with session-shaped `rawSession`; all other events keep detached dispatch. Non-recursion verified on host `0.3.0-rc.2` `dsh-agent-loop/lib/index.js:589–598,624–647` (`status` getter returns `"idle"` for `maintenance`, `setPhase` emits only on status-string change) plus `session.compactionInFlight` single-flight.
- `compactNow` outcomes and non-fault classification: `resolveCompactNow` binds via `Reflect.apply(fn, service, [agent, signal, undefined])` and returns null when `service` lacks callable `compactNow`; `CompactionService` required type stays `{ compactIfNeeded(...) }` unchanged so structural mocks still compile. Non-null result clears stash and returns `true`; `null` (no range) clears stash, cleans cause, arms no backoff, returns `false`. `isNonFaultCompactionAbort(error, signal)` = `signal.aborted || error.code === "busy" || error.code === "cancelled"`: non-faults arm no backoff, keep stash only for `error.code === "busy"` and `!signal.aborted` (so a busy agent retries on a later idle within TTL), clear stash on `cancelled`/signal abort. Real fault codes (`changed`, `summary`, `commit`, `persistence`) and unexpected errors rethrow to existing outer catch (`persistCompactionFailure` when `session.lastEstimate !== null`, clear stash, `false`).
- Race-free `pendingCauses` lifecycle (source-derived refinement beyond plan text): plan proposed moving `pendingCauses.delete` above the `enabled` check in `handleCompactionEnd` plus post-await `at === now` cleanup in `pre-step.ts`. Reading `events.ts` showed `handleCompactionEnd` previously read `pendingCauses` *after* `await failureBackoffClear(...)` and `await effectiveContextConfig(...)` while `session/event` dispatch is detached (`void dispatchSessionEvent(...)`) and `compactSurfaceRegion` appends `compaction/end` synchronously *before* `compactNow` resolves (verified VCC `src/region.js:228` and host `dsh-compaction-basic` `lib/index.js:489`). Doing only `at === now` cleanup after `compactNow` resolved would therefore delete `pendingCauses` *before* the detached handler read it, mislabeling `compactNow` receipts `trigger: "manual"`. Fix: `handleCompactionEnd` now captures `pending` and deletes `pendingCauses` **synchronously at the very top** (before `data.error` branch and before any `await`), using captured `pending` for `cause` after the `enabled` check; `pre-step.ts` uses `clearPendingCauseIfCurrent(runtime, sessionId, now)` (`at === now` identity) on all non-receipt exits. Covered by test with detached un-awaited `dispatchSessionEvent` calls inside `compactNow` mock proving receipt lands with `trigger: "task-complete"` and `engine: "vcc"` and empty `pendingCauses`.
- `/compact` fallback cleanup: runs only for `options.isIdleCaller` when no compaction service resolved or `task-complete` service lacked `compactNow`. Real host `command-compact` returns `{ kind: "success", text: "No compactable history yet." }` on `compactNow` `null` (no `compaction/end`) and `{ kind: "success", ..., sourceEventSeq }` on commit (`dsh-commands` `execute` returns `{ commandId, result }` with `result` frozen); `CommandExecution.result` extended with optional `text`/`sourceEventSeq` matching host shape. `"No compactable history yet."` returns `false`, clears stash and cause, no backoff; `undefined` (unknown command) cleans cause but keeps stash; non-`success` command `kind` keeps existing command-failure backoff behavior; other `success` clears any unconsumed cause and returns `true`.
- Preserved boundaries and receipt rules: Brain `llm/stream` `purpose: "compaction"` prompt wrapper unchanged (shapes model summarizer prompts; inert under deterministic `dsh-compaction-vcc` which calls no `llm/stream`). Fixed stale `shaping.ts:69` comment (it said "mutates trailing instruction message in place" while `messages.push` in `shaping.ts` has always appended a new user message — spec `Compaction Shaping` was already right). DSH has no trim and no `vcc-brain-read_omitted`/`vcc-brain-prune` tools (host `toolResultPruner` owns durable pruning). DSH compact receipts still observed for all landed cuts when enabled (`engine` `"vcc"`/`"shaped"`/`"unknown"` by `compaction/summary` provider, `trigger` from consumed `pendingCauses` or `"manual"`), unlike OpenCode stand-down (hook returns early on `isContextStale`, writes no `compact` receipts). All Brain recall/cross-session replies still scrub through `redact` policy.
- `compactNow`-absent fall-through guard: `pre-step.ts` pressure `compactIfNeeded` block is `else if (compaction !== null)` attached to `if (pending.cause === "task-complete")` so a `task-complete` idle attempt on a service lacking `compactNow` skips `compactIfNeeded` and reaches the plan's `compactNow`-unavailable `/compact` fallback step (self-review caught an initial `if (compaction !== null)` placement that would have intercepted that fall-through with `compactIfNeeded`; dedicated test proved red then green).
- Pre-commit 3-reviewer battery refinements folded in (round 2): (a) fixed `isDshVccCompactionService` null-`constructor` TypeError (`{ constructor: null }` passed `typeof === "object"`) and wrapped predicate in `try/catch` so hostile getters/Proxies also return `false` — previously reachable uncaught in `agent/pre-step` outside `try/catch`, where a throw rejects the host waterfall and aborts the turn (`dsh-agent-loop/lib/index.js:760,814–832`); predicate is now total and `agent/pre-step` observation block also guarded; (b) fixed post-`start` non-fault cancellation race found by `code-reviewer`: `compactSurfaceRegion` appends `compaction/end` with `error` BEFORE `compactNow` rejects with `ManualCompactionError` `"cancelled"`, so old `handleCompactionEnd` persisted failure backoff to disk and memory before `pre-step.ts` ever classified the error (and post-hoc clearing would race `handleCompactionEnd`'s post-await stamp) — fixed with `session.compactNowAttempt` (`{ errorEndSeen: boolean }` or null on `SessionRuntime`) so `handleCompactionEnd` delegates error `compaction/end` backoff to the in-flight `compactNow` caller (marks `errorEndSeen = true` and returns before any `await` or stamp), `pre-step.ts` inner catch handles non-faults with zero backoff and outer catch records real faults once, plus defensive outer-catch throw if `compactNow` ever resolves after `errorEndSeen`; non-Brain cuts (`compactIfNeeded`, `/compact`, user cuts) keep existing `handleCompactionEnd` backoff unchanged; (c) unexported `isNonFaultCompactionAbort` (module-private like sibling helpers), added module-local `DSH_VCC_PROVIDER` constant in `events.ts` (3 comparisons, no cross-module coupling), renamed `ctor` → `serviceConstructor` and `CompactNowFn` → `CompactNowMethod`, wrapped 140-char comment, aligned stale comments (`runtime.ts` `pendingCompaction`/`persistCompactionFailure`, `index.ts` `registerLoopEnforcement` call site, `pre-step.ts` `PreStepDeps`), fixed `preambleRefreshPending` spec sentence (sets `session.preambleRefreshPending = true` directly independent of `contextManagement.enabled`, no `markPreambleRefreshPending` symbol), tightened recovery-tool phrasing in Differences to `vcc-brain-read_omitted`/`vcc-brain-prune`, fixed brittle line pins in this entry to step/symbol wording, and fixed `index/deepseek.md:15` pre-existing false claim (host skips preamble section rather than blocking assembly).
- Verification: 21 tests failed red on pre-3C/fix-before product code across Phase 3C (19 in initial 3C fail-before, then 2 more in round-2 fail-before on unmodified pre-round-2 product code: `isDshVccCompactionService ... never throws` and `non-fault cancel emitting error compaction/end mid-attempt records zero failure backoff`; two accompanying backoff-preservation regression tests for real-fault and non-throwing error-end cases passed both before and after); all 52 tests in `pre-step.test.ts` + `events.test.ts` pass after. Package gates `packages/core`, `packages/opencode-v2`, `packages/deepseek` pass, and `bun run build` in `packages/deepseek` (running `bun ./scripts/build.ts`) exited 0, refreshing gitignored `dist/` that the symlinked `dsh-tui` profile resolves. Live DSH session confirmation still requires the user to restart their DSH profile; no live sessions were booted by agents.

### Core compaction compiler module removed and surviving helpers relocated (2026-12-23)

Decided 2026-12-23 by explicit user request (`"can you remove the dead weight then ??"` after review showed `packages/core/src/context/compiler.ts` still on disk). Supersedes the Phase 3A and Phase 3B clauses above stating core `compiler.ts` stays untouched (`"Core compiler.ts, recall.ts, and search.ts stay untouched"`): Phases 3A–3C retired local compaction overrides at runtime, and after their removal the compiler pipeline had zero non-test callers — `compileNodes`, `compileRegion`, `frameCheckpoint`, `joinCompiledEntries` were referenced only by `compiler.test.ts`. Keeping a ~1,200-line compiler alive solely for its own oracle tests and keeping projection-parity wrapper functions alive solely for parity tests violated the project's no-dead-weight stance.

- Deleted files and package export: `packages/core/src/context/compiler.ts`, `packages/core/src/context/compiler.test.ts`, `packages/pi/src/compaction-compiler.ts`, and the `./context/compiler` subpath export in `packages/core/package.json` are all removed. No adapter ever called core `compileRegion`/`compileNodes` after Phases 3A–3B, so no compaction behavior changes.
- Surviving helpers relocated to their domain homes instead of keeping a module named `compiler.ts`:
  - `context/tokens.ts` gains `estimateEntryTokens` (used by `recall.ts`, `search.ts`, and Pi's compaction lifecycle `summaryTokens` receipt field) plus `sanitize` and `truncateTokens` / `TruncatedText` (used by `recall.ts` and `search.ts`). Internal helpers (`tokenize`, `countTokens`, `isCjkChar`, `estimateDeepSeekTokens`) and surrogate-pair boundary helpers (`completeCodePointAtEnd`, `isHighSurrogate`) stay module-private; `tailTokens`, `completeCodePointAtStart`, `isLowSurrogate` and all noise/elision/budget/framing/memory-marker/`CompilerConfig` code are deleted. Oracle assertions for `estimateEntryTokens`/`sanitize`/`truncateTokens` moved into `tokens.test.ts` and passed red-before (`not a function` on `tokens.ts`) then green-after. The density estimator comment notes the distinction from `countTextTokens` (`gpt-tokenizer`).
  - `context/recall.ts` gains `CHECKPOINT_OPEN_TAG` and `CHECKPOINT_CLOSE_TAG` (already exported `./context/recall` subpath) alongside exported `projectToolResultText` and `isCheckpointSource` (both already imported by `recall.test.ts`, which now imports them from `./recall.ts` instead of `./compiler.ts`); `MessageSource` becomes module-private (no external importer existed). `search.ts` imports `estimateEntryTokens`/`sanitize`/`truncateTokens` from `./tokens.ts`.
- Pi branch-recall projection replaces compiler naming: `compaction-compiler.ts` renamed to `packages/pi/src/recall-projection.ts`, `toPiCompilerNode` renamed to `toPiRecallNode` (returning module-private `PiRecallNode`/`PiRecallBlock` types of identical field shape), with `stringifyPiInput` still exported for `recall-snapshot.ts` (the `export { stringifyPiInput }` re-export from `recall-snapshot.ts` is removed). Test-only wrappers `toPiSourcedNodes`, `toPiCompactionNodes`, `PiSourcedMessage`, and `PiSourcedNode` are deleted rather than kept for parity tests; their seq/skip and raw-vs-cleaned parity invariants are tested directly against `toPiRecallNode` and `buildPiRecallSpace` in `recall-projection.test.ts` (replacing `compaction-compiler.test.ts`) and `checkpoint-map.test.ts` / `recall-snapshot.test.ts`.
- Additional Pi test-only dead code removed in `recall-snapshot.ts`: `toPiSnapshotEvents` (never called by production; tests now assert placed-space tag/source projection via `toPlacedPiSnapshotEvents` and branch-walk seq skipping via `buildPiRecallSpace`), plus unused exports narrowed to module-private (`PiSnapshotEvent`, `PiCleanedPart`, `piSnapshotMessageToRecall`, `makePiSnapshotSessionFromEvents`). Duplicate `PiPlacedMessage` type definitions in `recall-snapshot.ts` and `checkpoint-map.ts` consolidated into the single definition in `recall-snapshot.ts` (`checkpoint-map.ts` imports it and `context-handler.ts` imports it from `./recall-snapshot.ts`).
- Explicitly left unchanged: `buildCompactionPrompt` (`context/compaction.ts`, live on OpenCode/Pi/DSH for prompt shaping), `recall.ts`/`search.ts` public API and behavior (live on Pi and DSH branch/durable recall tools), Pi legacy `checkpoint-map.ts` readers (`checkpoint-maps/*.json` written before Phase 3B remain readable so legacy `[vcc-compaction ...]` summaries stay recallable), and public-subpath-only types in `store.ts`/`session-compat.ts` outside this cleanup's compiler scope. Verification: test changes failed red on missing exports/modules before product edits and pass after, `tsc --noEmit` passes, Biome passes with zero warnings, package checks and full root `bun run check` pass. VCC compiler activity in sessions using an external engine (`[opencode-vcc-compaction vcc-compiler-debug-7 ...]` headers) belongs to that external plugin, never this package.

### Opt-in DSH active tool-result pruning below compaction thresholds (2026-12-23)

Decided 2026-12-23 by explicit user request (`"start with DSH pruning ?"` choosing the optional separate item in `docs/dev/context-optimization-plan.md:486-488`, which required explicit user go-ahead). Supersedes DSH-boundary sentences above stating durable pruning runs only inside backend pressure/overflow handling (Phase 3C entry: `"DSH has no trim and no vcc-brain-read_omitted/vcc-brain-prune tools (host toolResultPruner owns durable pruning)"` remains true on omission-store tools, while the host pruner's callers now also include Brain's opt-in turn-end pass).

- Verified host ground truth (`0.3.0-rc.2`): `@deepseek-ai/dsh-compaction-tool-result-pruner` `src/index.ts:136-182` implements `pruneSession(session): PruneResult` synchronously and model-free. It checks **no** `thresholdRatio` itself — it snapshots `session.surface.nodes`, replaces every `tool/result` whose text code points exceed the host pruner's own `thresholdChars` (default `8192`, head `4096`, tail `1024`, marker `\n\n[... tool result middle pruned ...]\n\n` — configured on the pruner plugin row, not a per-call arg) with adjacent `compaction/prune` shadow-price (`tokenMeter.estimateMessage`) and `tool/result` `surfaceOp: { op: "replace" }` appends citing `sourceEventSeqs`, returning `{ pruned, charsRemoved }`. Backends skip calling it on normal pressure below `thresholdTokens` (`dsh-compaction-vcc` checks `spec.thresholdTokens` and returns `null` before calling `prune.pruneSession`, then re-checks afterwards; `compaction-basic` likewise; `context-overflow` calls prune directly). After replacement the new surface nodes carry ≤ `thresholdChars` text, so repeat passes replace nothing (`pruned: []`, zero appends). `tokenMeter.measure()` folds `compaction/prune` claims synchronously so re-measuring right after `pruneSession` returns reflects the token reduction immediately. `dsh --profile dsh-tui --dump-config` confirmed both a root `tool-result-pruner` and preset-isolate `toolResultPruner` (`isolate: { compaction: true, toolResultPruner: true }`) — per-preset budgets live on the isolate pruner instance.
- Frozen `llm/stream` boundary preserved: Brain never mutates `llm/stream` arrays, never writes `surfaceOp` events itself, adds no omission store and no `vcc-brain-read_omitted`/`vcc-brain-prune` tools on DSH, and keeps `keepRecentTurns` parsed-but-reserved. Only the host pruner performs pruning via its sanctioned durable protocol. Originals stay in the append-only log (`snapshotEvents()`/`eventAt(seq)`), so recovery uses existing `vcc-brain-recall`/`vcc-brain-search` (`redact`-scrubbed) and VCC `recall`/`search` — no `read_omitted` needed.
- Documented tradeoff (`keepRecentTurns` caveat): host `pruneSession(session)` accepts only `session`, no turn-range or `keepRecentTurns` filter — calling it prunes **every** over-`thresholdChars` tool result on current surface, including tool results from the turn that just completed. Brain exposes no fake keep-turns protection; spec and user doc explicitly tell users to tune host pruner `thresholdChars` when they want only very large outputs pruned. No extra system-prompt text was added for pruning so preamble cache keys/renders are untouched.
- Config and activation: three flat keys under `contextManagement` (profile + project `.vcc-brain/config.json` merge/validation): `pruneToolResults` (boolean, default `false`), `pruneThresholdRatio` (number in `(0, 1]`, default `0.4`), `pruneFloorTokens` (non-negative finite number, default `16000`). Requires `contextManagement.enabled: true` AND `pruneToolResults: true` AND initialized Brain availability (Brain-unavailable `turn/end` takes the existing one-per-session refusal receipt path without pruning) AND completed `turn/end` (`reason.kind === "completed"`). Works in both backstop and `dsh-compaction-vcc` coexistence (`request` compaction pressure stand-down does not stand down pruning). Helper `PROJECT_CONFIG_TEMPLATE` scaffolds all three keys (`pruneToolResults: false`, `0.4`, `16000` — behaviorally unchanged defaults) and its setup guide describes DSH pruning accurately (agent flips `pruneToolResults: true` only when user explicitly asks).
- Deterministic trigger, anti-repeat, and execution safety:
  - Threshold is `max(pruneFloorTokens, floor(window * pruneThresholdRatio))` over host `tokenMeter.measure(session).totalTokens`, falling back to `pruneFloorTokens` when `window` is null/non-positive; non-finite or `<= 0` estimates never prune.
  - Guards skip while `session.pruneInFlight`, `session.compactionInFlight`, `session.compactNowAttempt !== null`, or `session.pendingCompaction !== null` (no stacking a prune on an already-stashed compaction cut or mid-compaction).
  - Anti-spam growth band: after any well-formed pass (even `pruned.length === 0`), `session.lastPruneTokens = pre-pass estimate` and another pass requires `PRUNE_RETRY_GROWTH_TOKENS = 16_000` tokens of growth above it; non-error `compaction/end` resets `lastPruneTokens = null` so post-cut surface starts fresh. Pruner resolution misses do not stamp `lastPruneTokens`, so late-starting services resolve on later turns.
  - Non-reentrancy: `maybePruneToolResults` runs inside `handleTurnEnd` after `await effectiveContextConfig`/`ensureSessionHydrated`, on a microtask outside host `session.append`'s synchronous `session/event` publication boundary (host JSDoc rejects appends reentered inside an open publication boundary). `maybePruneToolResults`, `pruneSession`, and `meter.measure` are synchronous, so pre-measure, `pruneSession`, post-measure, and the `session.lastEstimate`/`triggerState`/`pendingCompaction` commit in `handleTurnEnd` all run in one synchronous segment with no intervening `await` (prune receipt `appendReceipt` is awaited only after that commit, so an interleaved compaction cut during receipt I/O is never overwritten). Pruner's own replacement `tool/result` events hit Brain's observer which only adds `callId` to `completedCallIds` (a `Set` — no reentrant `append`, no double-counted tool work).
  - Service resolution (`prunerForSession` in `index.ts`, uncached per session call so misses self-heal): preset isolate realm via shared `presetServiceForAgentContext` (`agentPresets.serviceFor({ ctx }, "toolResultPruner")` keeping `serviceFor` bound via `Reflect.apply`) → `ctx.get("toolResultPruner")` in `try/catch` → root `context.inject(["toolResultPruner"])` capture. Top-level `inject` stays `["systemPrompt"]` so profiles without a pruner still activate.
- Trigger ordering and receipts: `pruneSession` runs **before** `evaluateTrigger` on `turn/end` and caller adopts `postEstimate` (`session.lastEstimate` also updated), so pruning that drops context below `ratio`/`hardCapTokens` avoids redundant compaction intent. Pruning appends a Core `PruneReceipt` (`kind: "prune"`, `trigger: "threshold"`, `at`, `tokens` pre-pass host estimate, `removed` host-meter token drop, `pruned` count, `charsRemoved` code points) via `appendReceipt` after trigger commit only when `pruned.length > 0` (zero-effect passes and backend-initiated `compactIfNeeded` prunes write no Brain `prune` receipt). Dedicated `kind` rather than `"trim"` so hydration never seeds `triggerState.fired["ratio"]` from a prune (all three harnesses' `if/else` hydration loops ignore `"prune"`; Core `isContextReceipt` validates its keys; `ReceiptFailureKind` adds `"prune"` for receipt write failures).
- Fail-closed backoff: `pruneSession` throws or returns malformed shape → catch without throwing into host; already-committed partial replacements remain durable (host contract); write no `prune` receipt; stamp in-memory-only `session.lastPruneFailure = { at, estimate }` (10-minute `FAILED_COMPACTION_COOLDOWN_MS` cooldown plus `dedupDeltaTokens(window ?? 0)` growth rule mirroring compaction backoff math) and re-measure `postEstimate` so `session.lastEstimate` and trigger evaluation stay accurate on partial replacements. Never stamps `lastCompactionFailure` or `failureBackoffSet` on disk — a prune fault can never suppress compaction or clobber compaction's on-disk cooldown. In-memory-only cooldown intentionally resets on process restart (pruning is model-free and synchronous, not an LLM retry loop). All three new `SessionRuntime` fields are backfilled in `sessionRuntime` for pre-existing shared `globalThis` runtime objects on hot reload.
- Verification: fail-before tests proved red first — 4 `config.test.ts` tests, 4 `events.test.ts` behavioral tests, 2 core `receipts.test.ts` tests failing on unchanged code, `prune.test.ts` failing module resolution on missing `src/prune.ts`, and Helper `cli.test.ts` scaffold test failing on the 3 missing keys; pass-before-and-after regression guards (`pruneToolResults` default off, Brain-unavailable refusal, non-completed turn/disabled gating, pruner-miss trigger behavior, hydration non-seeding) also present. Round-2 review closed a receipt-I/O interleaving race with a new deterministic gate-blocked `appendReceipt` test (`packages/deepseek/test/events-prune-race.test.ts`, red on staged code with `lastEstimate` regressed from post-cut 40k to stale 125k), moved `appendReceipt` after synchronous trigger commit, and narrowed `shouldPruneToolResults`/`PRUNE_RETRY_GROWTH_TOKENS`/`PruneTurnEndInput` to module-private per the module-privacy contract above (predicate gates covered through `maybePruneToolResults`). Package `tsconfig.check.json` excludes `test/`, so touched DSH test files were additionally verified with an explicit `tsc --noEmit` config including them (temporarily including `tsconfig.tests-tmp.json` removed immediately afterward; pre-existing test-only TS errors in untouched `tool.test.ts`/`package.test.ts` left untouched as out of scope).
