# Review — Pi Tier-1 round 3 (snapshot + recall/search tools)

## Scope (this session)

- `packages/pi/src/recall-snapshot.ts` (new) — Pi-side snapshot/cleaning/recall module on core `recall`/`search` contracts:
  - `cleanPiMessage` projects Pi `user`/`assistant`/`toolResult` messages (text, thinking→reasoning, toolCall, image→media label) to the shared cleaned-message envelope shape (`version`, `messages`, `count`, `lastID?`, `writtenAt`, version 1).
  - `rememberPiSnapshot`/`writePiSnapshot`/`readPiSnapshot`/`piSnapshotNeedsWrite` — same growth-guarded best-effort semantics as opencode-v2; per-session file under `<sessionDir>/vcc-brain/context-snapshot/<sessionID>.json`.
  - `toPiSnapshotEvents` assigns positional 1-based seqs (documented deviation: no `toCompilerNode` checkpoint alignment — Pi has no checkpoints yet; the shaping round must revisit this).
  - `resolvePiRecallSelections`/`recallFromPiSnapshot`/`searchPiSnapshot` + Pi reply formatters; `result` references require `tool/result` event type (same as core).
- `packages/pi/src/context-handler.ts` — snapshot maintenance in `maybeTrimPiContext` (untrimmed messages, before trim; per-session `PiSnapshotSeen` guard), plus `vcc-brain-recall` (`type`/`id`) and `vcc-brain-search` (`pattern`) tools with `details: null` and invalid-pattern handling.
- `packages/pi/src/index.ts` — `session_shutdown` resets the snapshot guard (`resetPiSnapshotSeen`, scoped then global fallback).
- `packages/pi/test/recall-snapshot.test.ts` (new) — 9 tests: role projection, empty/non-message drops, thinking/media mapping, write/read round-trip, growth-guard skip, missing→null, seq recall verbatim, result accept/reject, search hits with seq pointers.
- `packages/pi/test/namespaces.test.ts` — tools now exactly `["vcc-brain-read_omitted", "vcc-brain-recall", "vcc-brain-search"]`; pi-tuck non-collision intact.
- Not in scope: `session_before_compact` shaping, turn triggers, brain updates/refresh, cross-session recall — next rounds.

## Findings and resolutions

- Read the opencode-v2 `compaction-snapshot.ts` + `tool.ts` recall/search sections first and mirrored them; Pi-local cleaning only where message shapes diverge.
- `readOmission`-style null handling reused for snapshot classify (`failed`/`empty`/`ready` never diverge per tool).
- Core `resolveRecallReference` drives `result` validation structurally — Pi event type string is exactly `"tool/result"`.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| typecheck+tests | this round | green | `check.sh packages/pi`: 0 `error TS`, 5 files / 28 tests pass |
| fail-before | this round | proven | seq-base mutation (`+1` → `+0`): 3 failed (recall/search); restored → 28 passed |

- Root `bun run check` re-runs before release.
