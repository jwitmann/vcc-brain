# Review — outputs-only trim (input redaction removed)

## Scope (this session)

- `packages/core/src/context/trim.ts` — deleted `planInputOmission`, `PendingInput`, bash truncation, and the input-notice prepend in `buildTrimPlan`. Trim now replaces tool-result parts only; tool-call inputs pass through byte-intact. Header comment records the deliberate Magic Compact port divergence.
- `packages/core/src/context/trim.test.ts` — replaced the bash-truncation, `[Omitted]`-input, and input/output-independence tests with outputs-only tests: `:output`-only request keys, result-part-only replacements, no `[Omitted]` or input-notice text anywhere in the plan.
- `packages/core/src/context/notices.ts` — removed `inputOmissionNotice`; `outputOmissionNotice` is the single notice renderer.
- `packages/core/src/context/notices.test.ts` — removed the input-notice template test.
- `packages/core/src/context/compaction.ts` — default recovery rule now says tool *output* omission notices.
- `packages/core/src/context/store.ts` — index-key comment notes `:input` keys are legacy, readable but never newly written.
- `packages/opencode-v2/src/tool.ts` — `read_omitted`/`prune` descriptions say tool output, not input-or-output.
- `.vcc-brain-shared/specs/opencode-v2/implementation.md` — trim paragraph: inputs never trimmed, with the 2026-11-30 incident as the reason (`Last Updated` already 2026-11-30).
- `.dev-framework/review.md` — this file, rewritten fresh (prior pass covered the vcc threshold-compaction change, not this one).
- `docs/dev/decisions.md` — new `### Tool-call inputs are never trimmed (2026-11-30)` entry with the session-DB evidence; `[Superseded 2026-11-30]` notes on the falsified "Trim rewrites the request transiently" and "Hook mutations are transient" sections. Design-repo `spec.md` still states the old contract (that repo is outside this session's workspace; flagged separately).
- `docs/harnesses/opencode-v2.md` — trim paragraph now says tool outputs, inputs never trimmed.
- `README.md` (`f062a29`, pre-release check) — "Trim bulky tool I/O" → "Trim bulky tool output". Docs-only, `lint:md` clean.
- `AGENTS.md` (fork-local, git-excluded, intentionally uncommitted per hard rule) — context-management section demoted: `operator-context-management` is historical reference only with known-stale `spec.md`; live contract is `docs/dev/decisions.md` + `.vcc-brain-shared/specs/`. Docs-only cadence: prose-only edit, no product surface; `lint:md` run below covers tracked docs, and the file's own style matches the surrounding document.

## Findings and resolutions

- Root cause (evidence, not assertion): trim rewrote large `write`/`edit`/`apply_patch` inputs to the literal `"[Omitted]"` assuming hook mutations are transient. The host persists the mutated request into session history — session `ses_dd99b76fdffekZI9778V4T9ux1` stores `write` input `{"content":"[Omitted]"}` with `truncated:false` and a success result (2026-11-30 09:49 +07); the agent later copied the placeholder into a live `write`, producing a 9-byte file. Removing input redaction is the only safe fix: no placeholder string is inert once persisted, and warnings live in result parts the corruption path never reads.
- Tradeoff accepted: large file-writing inputs now resend in full; output omission (the real context saver) is untouched.
- No migration needed: old `:input` payloads in omission stores stay recoverable through `read_omitted` (store is key-agnostic); they are simply never written again.
- Design-repo follow-up left open: `operator-context-management/docs/spec.md` still specifies input omission and transient mutations — flagged to the user, that repo untouched.

## Peer-review battery

- `style-enforcer`: no blocking issues. Should-fix applied: header comment now notes the port divergence; long test title shortened; adjacent test comments merged.
- `code-reviewer`: no blocking issues. Should-fix applied: dead `if (output !== null)` removed after narrowing `CallOmissions.output` to non-nullable; `store.ts` key-shape comment now marks `:input` legacy.
- `pattern-guardian`: no findings — purely subtractive change, no new helpers, abstractions, or dependencies; `outputOmissionNotice` is the single notice owner.
- `test-grounder`: new trim tests fail on pre-fix code (2 failed: `:input` request keys present, input parts replaced) and pass on the fix — fail-before reproduced by running the new tests against `d5f61e0^` sources in a scratch tree (since removed); pass-after is the green gate below.
- Grounding-scratch bookkeeping (test-grounder working files, all removed after use; `git status` clean): `scratch-ground/context/trim.ts`, `scratch-ground/context/notices.ts`, `scratch-ground/context/trim.test.ts`, `scratch-ground/context/notices.test.ts`, `scratch-ground/context/tokens.ts`, `scratch-ground/utils.ts` (first staging attempt outside vitest's include roots — no tests found there, harmless); `packages/core/src/scratch-ground/context/` (same five files) plus `packages/core/src/scratch-ground/utils.ts` (second staging inside the include roots — produced the 2-failure fail-before evidence). The bare fragments some tooling reports (`2`, `context/`, `src/`, `utils.ts`, `src/trim.ts`, `src/notices.ts`, `context/trim.ts`, `context/notices.ts`) are path shards of those same scratch copies, not separate changes. No product file was touched by the grounding exercise; the only subsequent change is this review file itself (docs-only: `lint:md` clean, no specialist re-run — prior reports reused, scope unchanged).
- `bun run check` (root, after all fixes): 73 files, 656 tests, all green. `bun run lint:md`: 117 files, 0 issues. Commits `d5f61e0` (code) + `70aad0b` (spec) on `main`, not pushed.
- Docs follow-up (`3df6e6c`): `docs/dev/decisions.md` + `docs/harnesses/opencode-v2.md` — docs-only, `lint:md` clean, no specialist re-run (product scope unchanged, prior reports reused).
