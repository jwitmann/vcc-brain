# Review — Pi Tier-1 round 2 (trim wiring + read_omitted)

## Scope (this session)

- `packages/pi/src/context-trim.ts` — refactored to core two-phase shape: `planPiTrim` collects `PiTrimRequest[]`, `buildPiTrimNotices(requests, ids)` maps store-assigned IDs to replacements. Payloads the store rejects keep original content.
- `packages/pi/src/context-handler.ts` (new) — `loadPiContextConfig` (`~/.pi/agent/settings.json` → `vcc-brain.contextManagement`, fail-loud), `trimPiMessages` (store-first via `storeOmissions`, count-capped `pruneOmissions`, `TrimReceipt`), `maybeTrimPiContext` (single-handler trim pass), `registerPiContextManagement` (`vcc-brain-read_omitted` tool with `details: null` per `AgentToolResult`).
- `packages/pi/src/index.ts` — single `context` handler runs trim (best-effort) then prepends the cached preamble; no second `context` registration.
- `packages/pi/test/context-trim.test.ts` — 8 tests (two-phase build drops store-rejected requests; config parse accept/reject).
- `packages/pi/test/namespaces.test.ts` — mock gains `registerTool`; asserts exactly `["vcc-brain-read_omitted"]` plus continued pi-tuck non-collision (comment updated: no competing compactor, trim + recovery tool allowed).
- `packages/pi/test/index.test.ts` — mock gains `registerTool` + `sessionManager` (`getSessionId`/`getSessionDir`); trim stays off in these tests (no settings block → disabled default).
- Not in scope: snapshot/recall tools, `session_before_compact` shaping, triggers, brain updates/refresh, cross-session recall — next rounds.

## Findings and resolutions

- Typecheck drove the fixes: `AgentToolResult` requires `details` (added `details: null`); `readOmission` value can be `null` (treated as unreadable with reason).
- Single-handler decision: two `context` registrations would risk replacement clobbering, so trim runs inside the existing preamble handler (`maybeTrimPiContext`), not a second `pi.on("context")`.
- Receipt shape conforms to core `TrimReceipt` (`trigger: "ratio"`, `tokens`/`removed` = measured removed tokens, `omissions`); `appendReceipt(receiptRoot, sessionID, …)` matches the `(root, sessionID, receipt)` signature.
- Store root is per-session (`<sessionDir>/vcc-brain/omitted`); session identity from `sessionManager.getSessionId()`/`getSessionDir()`.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| typecheck+tests | this round | green | `check.sh packages/pi`: 0 `error TS`, 4 files / 19 tests pass |
| fail-before | this round | proven | pre-mock-update run: 7 failed (registerTool missing, sessionManager missing) → post-fix 19 passed |

- `bun run check packages/pi`: green (4 files, 19 tests). Root `bun run check` re-runs before release.
