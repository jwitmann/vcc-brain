---
description: "@jwitmann/vcc-brain-core source map"
read_if: Working in packages/core or changing memory loading and preamble rendering
---

# VCC Brain Core Index

## Guidelines

- Index all files and directories covered by this subindex.
- If a directory is large or low-value, only index the directory; do not list every file.
- For each entry, provide a concise description of contents; do not provide descriptions for generic files like package.json or configs: describe with "Ditto".
- **Maintain when files or layout in this area change.**

## Coverage

- `packages/core/`

## Architecture

- `@jwitmann/vcc-brain-core` is the private, harness-agnostic runtime package. It reads VCC Brain memory concurrently with portable Node APIs and returns independent typed partition results for harness adapters and preamble rendering.

## `packages/core/` Index

- `tsconfig.check.json` - Package-scoped source typecheck configuration

### `packages/core/src/memory/`

Read-only memory module with no barrel export.

- `common.ts` — Memory-specific filesystem reads, content-free readable-file checks, and load error
- `frontmatter.ts` — Project Index frontmatter types and non-throwing parser enforcing non-empty required metadata
- `project.ts` — Project partition structural status/full loading and recursive index discovery
- `user.ts` — User partition structural status/full loading
- `load.ts` — Concurrent overloaded status-only or full per-partition snapshot orchestration
- `load.test.ts` — Memfs-backed status, empty, complete, malformed-frontmatter, ordering, and independent obstruction coverage

### `packages/core/src/`

- `preamble.ts` — Version-selected renderer for guidance, all-or-nothing memory injection, recovery diagnostics, and setup warnings
- `preamble-refresh.ts` — Greeting gate, refresh floor, and policy-inclusive preamble fingerprint driving opt-in re-renders
- `agent-policy.ts` — Shared per-agent preamble override contract: policy shape, base-threaded map parser, ordered-key resolution with `default` entry fallback, and guidance combination with character budget
- `agent-policy.test.ts` — Policy defaults, merge-over-base, rejection, budget, resolution order, default entry, and guidance combination coverage
- `preamble.test.ts` — Guidance, memory injection, recovery diagnostic, index formatting, warning, and deterministic rendering coverage
- `preamble-rollout.ts`, `preamble-rollout.test.ts` — Machine-stable 80/20 preamble selection, beta override, OS identity reads, and fallback coverage
- `utils.ts` — Generic result, type-guard, and error utilities shared across core modules
- `helper-binary.ts`, `helper-binary.test.ts`, `helper-binary-process.test.ts` — Shared `vcc-brain-helper` subprocess runner with timeout/abort SIGTERM-to-SIGKILL escalation, plus unit and real-process coverage

#### `packages/core/src/context/`

Runtime context-management and recall modules (Brain never compiles local compaction checkpoints; compaction prompt guidance is prompt-only).

- `store.ts`, `store.test.ts` — Append-only omission payload/index store, tombstone-aware per-session pruning, and cross-session sweeps with safety path checks
- `trim.ts`, `trim.test.ts` — Tool-output-only trim planning (`planTrim`, `planTrimBatched`), batched omission storage, and size-floor `exceedsTrimLimit` / `DEFAULT_OUTPUT_TRIM_LIMIT`
- `tokens.ts`, `tokens.test.ts` — `gpt-tokenizer` request token counting and provider-anchored ratio estimator plus shared fixed-density `estimateEntryTokens`, `sanitize`, and `truncateTokens`
- `cache-step.ts`, `cache-step.test.ts` — Canonical JSON SHA-256 hashing, shared DSH `normalizeDshParts` block normalization and shared Pi `normalizePiBaselines`/`piCurrentToolsSignature` mapping/replay helpers, per-message token/signature baselines, and common-prefix comparison shared by live and harvested `cache-step` telemetry
- `triggers.ts`, `triggers.test.ts` — Deterministic trigger evaluation (`ratio`, `hard-cap`, `task-complete`), `exceedsThresholds`, and dedup delta arithmetic
- `receipts.ts`, `receipts.test.ts` — Append-only per-session context receipt log writers and readers, `ContextReceipt` union, and validators including log-only `CacheStepReceipt` / `isCacheStepReceipt`
- `compaction.ts`, `compaction.test.ts` — `buildCompactionPrompt` `<compaction-instructions>` text for host summarizers with default omission-recovery rule
- `notices.ts`, `notices.test.ts` — Model-facing omission notice and missing/pruned payload reply strings
- `anchor.ts`, `anchor.test.ts` — Session task-anchor KV persistence, text views, and preamble resume section rendering
- `session-slot.ts`, `session-slot.test.ts` — File-backed per-session KV slots (`slotSet`, `slotGet`, `slotClear`)
- `failure-backoff.ts`, `failure-backoff.test.ts` — File-backed compaction failure backoff state and TTL cooldown helpers
- `recall.ts`, `recall.test.ts` — Durable-log recall (`recallSession`, `parseSeqSpec`, `resolveRecallReference`, projection helpers, `<compacted-checkpoint>` tag constants) plus session-compat accessor tests
- `search.ts`, `search.test.ts` — Regex/keyword durable-log search (`searchSession`, `dropPhantomSeqZeroHits`, `InvalidSearchPatternError`)
- `session-compat.ts` — Cross-version duck-typed session event accessors (`sessionEvents`, `sessionEventAt`) shared by recall and search

#### `packages/core/src/redact/`

- `redact.ts` — Single fail-closed scrub call for every model-read boundary: tool-output, guidance, and checkpoint-body wrappers over the detector, plus fixed refusals
- `policy.ts` — Redaction policy shape, default-on resolution, own-property preset validation, shared `redact` block parser, and the cache/fingerprint config hash
- `redact.test.ts`, `preamble-scrub.test.ts` — Masking, allowlist, preset rejection, failure-refusal, perf-budget, and render-time scrub coverage

#### `packages/core/src/prompts/`

- `preamble-v1.ts` — v1.1 VCC Brain guidance and tenets; embeds core document templates
- `preamble-v2.ts` — v2.0 revised context-maintenance guidance and tenets; embeds core document templates

#### `packages/core/src/templates/`

- `project-index.ts` — Main Project Index document syntax template
- `project-subindex.ts` — Project Index subindex document syntax template
- `catalog.ts` — Project / User Catalog document syntax template
