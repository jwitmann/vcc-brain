# Peer Review — jscpd Duplication Gate Port + Shared-Core Extraction

Date: 2026-11-30
Scope: this session's port of the reference repo's duplication gate (`lint:dup`, jscpd threshold 0) and elimination of all reported clones by extracting shared code into core. Commit on `main`: `e5d69d8` (plus review-fix content folded in before commit; no separate fix commit). Prior sessions (Pi `vcc` retirement `8c0d6ea`/`2d43e00`) are out of scope and not re-run.

## Changed files (full paths)

Product code:

- `packages/core/src/helper-binary.ts` (new) — shared `vcc-brain-helper` subprocess binding: `HELPER_BIN`, `HELPER_TIMEOUT_MS`, `HELPER_MAX_BUFFER_BYTES`, `HelperRunResult` (with `cancelled`), `HelperRunOptions`, `runHelperBinary`, `helperReply`. Pi's R3-hardened superset semantics (signal validation, 4 MiB truncation diagnostic, abort mapping).
- `packages/core/src/context/search.ts` — added `dropPhantomSeqZeroHits` (seq-0 pad filter + summary rebuild, verbatim port of the two inline versions).
- `packages/core/package.json` — `./helper-binary` export subpath.
- `packages/pi/src/search-sessions.ts` — deleted local spawn block (~95 lines); imports `helperReply`, `runHelperBinary`, `HelperRunResult` from core.
- `packages/pi/src/recall-snapshot.ts` — inline seq-0 tail replaced with `dropPhantomSeqZeroHits`; import added.
- `packages/deepseek/src/tool.ts` — deleted local `HELPER_BIN`/`HELPER_TIMEOUT_MS`/`helperBin`/`HelperRunResult`/`runHelperBinary` (~40 lines); core import; two call sites pass explicit `null`; header comment repointed at core.
- `packages/opencode-v2/src/tool.ts` — same extraction as deepseek; two call sites pass explicit `null`.
- `packages/opencode-v2/src/compaction-snapshot.ts` — inline seq-0 tail replaced with `dropPhantomSeqZeroHits`; import added.

Tests:

- `packages/core/src/helper-binary.test.ts` (new, 9 tests) — mocked `node:child_process`: contract constants, success (timeout/maxBuffer/signal-undefined asserted), stderr-wins, both overflow codes with exit-2 fallback, error-message fallback, pre-aborted short-circuit, non-signal shim tolerance, bin override, `helperReply` mapping.
- `packages/core/src/context/search.test.ts` — new test drives a genuine seq-0 message match through `searchSession`, asserts the pad hit drops, the live hit stays, the summary rebuilds, and `truncated`/`tokens`/`pattern` carry over.
- `packages/pi/test/search-sessions.test.ts` — `runHelperBinary` imported from core; import order fixed.

Tooling/docs:

- `.jscpd.json` (new) — threshold 0, `minTokens: 150`, ignores tests/md/dist/node_modules.
- `package.json` — `jscpd@^5.4.3` devDependency, `lint:dup: jscpd packages` script.
- `bun.lock` — jscpd install entry.
- `scripts/check.sh` — root flow runs `bun run lint:dup` after `lint:md` (`release.sh` validation inherits it via `bun run check`).
- `.vcc-brain-shared/specs/reference/release.md` — new `## Validation` section: gate stages, threshold-0 extract-not-exclude policy, `**/*.md` exclusion rationale (per-harness skill/README prose cannot share source).

## Review battery

Product code got the full battery (pattern-guardian + style-enforcer + code-reviewer, parallel subagents, report-only). No specialist was re-run beyond its invalidated scope; docs changes (`release.md` section) were covered by style-enforcer as part of the diff.

| Reviewer | Scope | Outcome |
|----------|-------|---------|
| pattern-guardian | working-tree diff + new files + residue grep | Clean: placement, naming, API shape, md-exclusion rationale conform; no second-way residue |
| style-enforcer | full diff + new files | 4 Should-fix (deepseek stale header, pi test import order, core import sorting ×2, pi restatement comment) → all fixed; targeted re-run clean |
| code-reviewer | diff + core module + call-site audit | 3 Should-fix (success-test maxBuffer/signal asserts, overflow exit-2 assert, genuine seq-0 phantom test) → all fixed; targeted re-run clean |
| test-grounder (evidence below) | red→green + suites | `lint:dup` failed with 3 clones before, 0 after; full `bun run check` 88 files / 849 tests green |

## Findings and resolutions

### Should-fix — resolved (style)

1. Deepseek header comment described the moved `execFile` spawn as local, contradicting the new core-import note. Repointed at core `helper-binary`.
2. Pi test import placed relative `../src` before the core package import, diverging from neighbor convention. Swapped.
3. Core import groups unsorted in both `tool.ts` files (`helper-binary` before `context/*`). Reordered to `context/*`, `helper-binary`, `utils`.
4. Pi restatement comment duplicated core's `helperReply` contract. Deleted.

### Should-fix — resolved (tests)

1. Core spawn success test did not pin `maxBuffer`/`signal` — the exact contract deepseek/opencode rely on. Asserts added.
2. Overflow test did not assert the exit-2 fallback for string error codes. Assert added.
3. Phantom test used a hand-spliced hit list instead of a genuine seq-0 match. Rewritten around a real pad-event match with carry-over asserts.

### Notes (no action)

- Deepseek/opencode-v2 keep their own reply shape (raw `output` + `exitCode`, no `helperReply`): deliberate preserved tool-visible contract, not drift.
- Codex (`spawnSync` bootstrap) and Claude Code (`$.process.run`) shell the helper once each through different mechanisms: different operation, below threshold, correctly left alone. Flagged: `codex/test/hook.test.ts:76` has an unrelated `helperBin` fixture (bin-directory helper, distinct meaning).
- Opencode `tool.ts` retains pre-existing `context/search`-before-`context/anchor` order within its group: pre-existing, out of scope, untouched.
- `**/*.test.ts` jscpd exclusion is deliberate (test doubles/fixture shapes); the prose exclusion means doc drift stays a human-review concern on doc changes.
- `bun add` cache write was denied outside the workspace sandbox (`~/.bun/install/cache` EACCES); installed with `--cache-dir /tmp/bun-cache` and restored `core.hooksPath` afterwards per repo rules.

## Grounding evidence

- Red: `bun run lint:dup` on the pre-change tree reported 3 clones (deepseek↔opencode-v2 44-line spawn; opencode-v2↔pi 29-line seq-0 tail; claude-code↔codex 15-line skill prose) and exited 1 over threshold 0.
- Green after extraction + `**/*.md` exclusion: `Found 0 clones`, exit 0. Full `bun run check` (format, lint, lint:md on 118 files, lint:dup, typecheck, tests): 88 files, 849 tests, all pass. Per-commit hook gates (`packages/core`, `packages/opencode-v2`) passed on `e5d69d8`.
- Fail-before on the moved behavior: the adapter suites (deepseek/opencode mocked-`execFile` tool tests, pi stub-script integration tests, opencode/pi search/snapshot tests) exercise the core implementation unchanged and pass; new core unit tests pin the spawn contract and phantom-drop semantics directly.
