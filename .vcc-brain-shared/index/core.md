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
