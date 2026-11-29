# Compaction Anchor

Last Updated: November 29, 2026

Deterministic task-orientation preservation across compaction. Summarization is lossy about priorities: checklist position, active plan path, and uncommitted-state sketch degrade through the summarizer exactly when they are most needed. This contract closes that loop without trusting the summarizer: a session-namespaced, file-backed KV record written by hook, read back by id-checked rule. The summary header stays as an accelerator, never the mechanism.

## Concepts

- **Anchor record**: typed state, not prose. Fields: `version` (schema version, currently `1`), `session_id`, `task_id` (plan path or explicit task id), `written_at` (full ISO-8601 UTC), `plan_paths` (array of repo-relative plan files), `checklist` (`done` array, `current` string or null, `next` array), `working_tree` (one `git status --short` line per entry, or null), `mid_through` (one-line caller-supplied "what I was mid-way through", or null). Explicit nulls throughout; no optional fields.
- **Slot**: one record per session. Backing is `context-anchor/<session-id>.json` under the adapter state directory (working state, never shared knowledge). Session id namespaces concurrent work: parallel slices sharing a project directory never share a slot, so last-writer-wins corruption is structurally impossible. The file mechanics (atomic write, torn-reads-as-absent, path-segment gating) live in the shared `session-slot` helper; the compaction-failure backoff (`context-failure-backoff/<session-id>.json`) is its second consumer.
- **Staleness rule**: the `session_id` match is the entire staleness policy. `get` returns the record iff the stored `session_id` equals the resuming session; mismatch or missing file returns null and the session behaves exactly as today. No TTL: a week-old anchor for the same unfinished task is still correct; yesterday's anchor for a different task is poison. Timestamps inform, ids decide.

## Core behavior

- Interface (`packages/core/src/context/`, alongside `compaction.ts`): `anchor.set(state)`, `anchor.get(session_id)`, `anchor.clear(session_id)`. Callers never parse the file; the schema versions in one place.
- Writes are atomic (write-temp-then-rename) so a compaction racing shutdown never leaves a torn record. A torn or unparseable file reads as absent (null), never as state.
- Lifecycle owner is the task command, three transitions only: set on task start, rewrite by the pre-compaction hook, clear on task completion. Clearing on completion is load-bearing: a valid-looking anchor for finished work is the single poison vector, and only the completion path can produce it. The OpenCode producer is the `vcc-brain-anchor` agent tool (`stage`/`clear` actions); the hook consumes the staged entry once, retaining it on write failure for retry at the next compaction.
- Write failures (unwritable disk) warn once in the compaction receipt and continue. Degraded to today's behavior, never worse.

## Shaping behavior

- `CompactionPromptInput` gains the anchor as a rendered `<task-anchor>` view with a reproduce-verbatim rule, in the same protection class as the omission-notice rule. Documented accelerator: when the summarizer obeys, the resumed session orients without extra reads; when it does not, the disk record plus the resume rule still recovers everything. Failure modes are independent by construction.

## Preamble behavior

- One resume line: after a compaction receipt, `anchor.get(session)`; on hit, re-read the named plan paths and refresh `git status` before acting; on miss, unchanged behavior. The normative behavior lives here; `preamble.md` gains the resume line and defers to this spec. Adapters whose preamble render is cached per session evict the entry when the anchor lands, so the resume section appears on the next render even with refresh disabled.

## Host bindings

- Core owns format, interface, and lifecycle. Each adapter wires its own pre-compaction hook (write) and resume check (read). OpenCode first (producer: `vcc-brain-anchor` agent tool; eviction callback into the preamble cache); DSH reuses the helpers at its own hook points; Pi inherits when the adapter lands. One new tool per adapter at most, no new stores.

## Tests

- Unit (core): set-to-get round-trip; id-mismatch returns null; missing file returns null; torn file returns null; clear removes; shaping output byte-identical when no anchor is present.
- Adversarial live proof (the determinism test): scratch session, compact mid-task, hand-delete the summary's anchor header to simulate summarizer disobedience, resume. Orientation must recover from disk alone. This test passes with the summarizer adversarial, which is what proves determinism rather than obedience.

## Non-goals

- Multi-task anchors within one session (one slot per session; task switch rewrites).
- Cross-session handoff (anchor is namespaced, not shared).
- Content preservation (payloads stay in history/recall; the anchor preserves orientation only).
- TTL-based expiry or background pruning (completion-clear plus id-check cover it; orphaned slots are inert).
