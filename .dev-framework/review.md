# Review — pi-tuck coexistence (namespace guard + spec probe notes)

## Scope (this session)

- `packages/pi/test/coexistence.test.ts` (created, then renamed below — not present on disk; listed because this session created it): first version of the namespace-guard test with an array-push capture helper.
- `packages/pi/test/namespaces.test.ts` (new; rename of the above) — asserts the adapter registers exactly `context`/`session_start`/`session_shutdown` plus the three `vcc-brain:*` commands, and claims none of pi-tuck 1.11.1's command (`tuck`, `tuck-incident`) or compaction-event (`before_provider_request`, `agent_start`, `agent_settled`, `message_start`, `message_end`, `model_select`, `session_compact`) namespaces. Header comment cites the pi-tuck version/source and states the live-probe limit. Capture helper converged on the `Map`-based shape per pattern-guardian.
- `.vcc-brain-shared/specs/pi/implementation.md` — new `### Coexistence Probe` subsection under Potential Compaction Source: no `context`-handler conflict, `hostMessages` accounting note, footer `statuses` threading, joint-install result, test pointer; `Last Updated` → November 30, 2026.
- Environment (not a repo change): local `packages/pi` installed into Pi alongside `npm:pi-tuck` (`~/.pi/agent/settings.json` lists both). No product code changed — the probe confirmed no adapter change is needed.
- (Earlier in the session, pre-existing state, not this change: outputs-only trim fix, patch release `helper@v1.15.1`/`opencode-v2@v2.9.1`/`pi@v1.6.1`/`deepseek@v0.8.1` already published to npm by the operator.)

## Findings and resolutions

- Static coexistence holds: pi-tuck never touches the `context` hook (prepend-ordering hazard absent by construction); its `hostMessages` code option exists for exactly this injection shape but has no settings-file equivalent, so the default install undercounts requests by one preamble — cuts trigger marginally late, acceptable, no adapter change.
- Footer coexistence holds: pi-tuck replaces Pi's footer render but threads the `statuses` map through, so the `__operator` slot keeps rendering.
- `session_shutdown` is the one shared event; each extension clears only its own state — no interference.
- Live-provider chaining across real cuts is still unprobed (no logged-in provider in this environment); the test and spec both state that limit rather than claiming it.
- Static chain proof (workflow `tuck-chain-proof`, opencode-go/muse-spark-1.3-contributor, source-inspection only): SAFE, no adapter change. Cut rewrites saved history only (`session-manager.js:198-220,905-915`, `cut.ts:73-114`); context-hook output is a discarded per-request clone (`runner.js:1020-1054`); hook re-runs per request (`sdk.js:277-282`, `agent-session.js:493-512,593-601`); `context` precedes `before_provider_request` (`runner.js:1016-1020,1083-`) and pi-tuck's payload hook is ACT_NOW-only (`compaction.ts:373-380`). Recorded in the spec; test-grounder limit above is retired for chaining order (namespace-staleness limit stands: test pins pi-tuck 1.11.1 surface).

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | agent-16 | reported → applied | 1 blocking: duplicated registration-capture helper in `coexistence.test.ts` (second capture shape vs `index.test.ts` `createExtension`); fixed by converging on the `Map`-based capture shape; rename to `namespaces.test.ts` preserves the reviewed assertions plus a version-citation comment, no re-run (scope unchanged) |
| code-reviewer | agent-17 | reported → applied | Clean; 2 non-blocking notes applied: pi-tuck version/source citation comment added, file renamed `coexistence.test.ts` → `namespaces.test.ts` so the name claims only what the test checks |
| style-enforcer | (inline) | done | Import order, `.ts` suffixes, `as unknown as ExtensionAPI` cast, `test()` naming match neighbor test files; `lint:md` clean |
| test-grounder | (inline) | grounded with limits | New test passes on final tree (11/11 in `packages/pi`); fail-before is vacuous by construction — the test pins current registration behavior against a new invariant, there is no pre-fix code it could fail on. Live-cut chaining has no test (no provider); documented as follow-up, not claimed |

- `bun run check packages/pi`: green (3 files, 11 tests). `bun run check` (root): green — 74 files, 658 tests. `bun run lint:md`: 117 files, 0 issues (one blank-line fix applied to the new spec subsection).
- ODF template drift (6 files) and session-duty gate items are noted as pending and unrelated to this change; no commit made in this session (release/push are operator actions).
