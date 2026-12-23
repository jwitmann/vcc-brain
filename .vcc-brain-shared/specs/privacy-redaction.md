# Runtime Redaction

Last Updated: December 23, 2026

No VCC Brain tool output ever places a machine-shaped secret into a model turn. Turns leave the machine; everything else is local. Scrubbing is render-time only: stores stay raw on disk, and every model-bound reply scrubs on the way out.

## What counts as a secret

Machine-shaped credentials: provider keys, tokens, private keys, connection URIs, `KEY=` and quoted assignments, and patterned PII under the active preset. Bare-prose weak passwords (`my password is hunter2`) are explicitly out of scope: unstructured prose is not worth false-positiving the whole index to chase. Weak single-dictionary-word values with no key nearby are best-effort and not promised. The `llm` preset additionally catches bare copulas (`my password is X`).

## Scrubbed surfaces

Every reply that enters a turn scrubs through the resolved policy:

- Preamble render, including the anchor resume section, agent guidance fragments, and load-failure diagnostics. Tier 2 (`vcc-brain-helper preamble` stdout) inherits it at the Helper boundary that renders it.
- Same-session recall, search, and omission-restore outputs on each adapter that provides them.
- Cross-session query excerpts at the Helper source, double-scrubbed at each adapter boundary.
- Full-session cross-session pulls at the Helper source and at each adapter boundary.
- Compaction prompt and checkpoint bodies that embed free text into a model-bound compaction view: on OpenCode backstop prompt shaping, staged `<task-anchor>` free text is scrubbed via `scrubToolContent` before building `<compaction-instructions>` (so the summarizer asked to reproduce it verbatim cannot copy raw secret-shaped text); where an adapter compiles checkpoint bodies locally, per-entry scrubbing keeps a failing entry's `(seq N)` pointer and drops its body, leaving it recallable through the masked restore path.

Scrubbing precedes any truncation or excerpt windowing: token budgets and excerpt windows cut masked text, never raw text, so a secret split by a boundary never survives as a fragment the detector cannot match.

Tool descriptions disclose masking (`secret values are masked`) so the model does not chase raw values in retry loops. A scrub failure fails closed: tool outputs return a fixed refusal (never raw text), a preamble content scrub failure serves a fixed redaction refusal (the Brain loaded fine, so the diagnostic must not point at initialization; a diagnostic scrub failure serves that same shape), an anchor scrub failure fails the render, an OpenCode compaction-prompt anchor scrub failure serves the fixed refusal text inside `<compaction-instructions>`, a checkpoint entry drops its body, and a guidance scrub failure drops the fragment while keeping the already-scrubbed preamble. Callers learn only whether something masked: no values, detectors, kinds, or counts cross the boundary, and no mask-to-original map exists anywhere. `preset` validation is own-property only: inherited names (`toString`, `constructor`) reject at parse, so no config can smuggle an unknown preset into a detector outage.

## Raw surfaces (local only)

- Snapshot, omission-payload, and log files stay raw on disk behind `0700`/`0600`.
- Helper CLI stdout is raw only for commands no adapter injects. `preamble` is the exception: Codex and Claude Code spawn it and inject stdout into a turn, so it resolves the project policy and renders scrubbed like the Tier-1 adapters. Operating a harness by hand (`status`, `memory check`) prints local text.
- Shell access (`cat`, editor reads) is outside this contract and attributable to whoever ran it. Our tools offer no raw escape hatch: a `--raw` flag would put the secret into a turn with extra steps.

## Policy

`{enabled, preset, allows[]}`, default on / `llm` preset / empty allowlist. `preset` names a `flare-redact` preset; `allows` holds exact values that must never mask (example keys, test fixtures), compared exactly, never as patterns. A present block with a wrong-typed value is a parse failure, never a silent fallback; a broken block resolves to the default-on policy (over-scrub, never under-scrub).

Surfaces, in merge order:

- OpenCode: `vcc-brain.redact` in `opencode.json` (legacy `operator.redact` accepted), merged over by top-level `redact` in `<project>/.vcc-brain/config.json`.
- Pi: `vcc-brain.redact` in the Pi settings file; no project file.
- DeepSeek main bundle: profile `redact` merged over by the project file. The standalone recall bundle (`vcc-brain-tool-recall` loader row) resolves the project file over the defaults per call: profile-level `redact` does not reach it.
- Codex and Claude Code: no harness-side setting. The whole surface is the top-level `redact` in `<project>/.vcc-brain/config.json`, read by the `preamble` command that renders the text they inject. A Tier-2 operator allowlisting a fixture key or diagnosing over-masking edits that file.
- Helper excerpts resolve the project file per query over the defaults. `recall-cross query` and `recall-cross recall` scope it the same way: `--project-dir` when stated (the adapters pass it on both), else the helper's working directory.

The resolved policy hash joins every preamble cache key and the refresh fingerprint, so preset switches, toggles, and allowlist edits invalidate stale renders instead of serving them. The redactor version joins the same keys, so detector upgrades invalidate too. `fingerprintPreamble` requires the policy argument (null means the default): an omitted policy on a fingerprint is the one silent failure mode available, since the render would move while the fingerprint stood still.

## Non-goals

Stored masking stays out: the index, snapshots, and omission stores keep raw bytes, so no scrub-version fingerprinting and no forced reindex. Restores are structure-faithful but value-masked; reference continuity across masked values (stable per-session placeholders) and project-specific detector shapes are explicit headroom in the library (`createSession`, `definePolicy`), not this build. Own-session restores show placeholders where secret values were: the provider already holds the live originals, and resuming work never needs the values back through our tools.
