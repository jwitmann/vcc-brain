# Shared Partition Catalog

## Tree

Repository-wide VCC Brain product knowledge published with the project.

- `README.md`
  - Description: Contributor-facing introduction to VCC Brain.
  - Read If: Do not read during normal agent work; written for newcomers without VCC Brain installed.
- `vcc-brain.md`
  - Description: Repository tooling, engineering, documentation rules, and harness adapter development instructions.
  - Read If: Auto-injected.
- `catalog.md`
  - Description: This catalog.
  - Read If: Auto-injected.

### `specs/` - Published system contracts

- `reference/implementation.md`
  - Description: Complete adapter contract every harness adapter must satisfy, plus the accepted reference implementation shapes: resolution and injection pathways, failure semantics, commands, status, installation, and runtime shape.
  - Read If: Implementing or reviewing any harness adapter.
- `reference/guides.md`
  - Description: Harness guide standard — implementation relevance and completeness requirements, source-over-docs verification, verification-notes placement, privacy boundaries, and maintenance rules for `.vcc-brain-shared/guides/<harness>/`.
  - Read If: Writing or reviewing any harness guide.
- `reference/release.md`
  - Description: Contributor checklist for shipping an adapter package — package shape, Helper integration, documentation, and release automation. Maintainer release duties live in the private partition.
  - Read If: Shipping an adapter package or cutting a first release.
- `reference/coexistence.md`
  - Description: Foreign compaction-engine coexistence contract — detection over declaration, per-harness signals, holster rule, and receipt attribution for the compaction seam.
  - Read If: Changing engine ownership, stand-down, mode handling, or compaction receipts on any adapter.
- `preamble.md`
  - Description: Preamble composition, injection order, instruction authority, catalogs and index injection, all-or-nothing diagnostics, and conditional warnings.
  - Read If: Changing preamble composition, authority, warnings, or diagnostics.
- `commands.md`
  - Description: Command contract for the three VCC Brain workflows (`user-init`, `project-init`, `index`) and their setup guides.
  - Read If: Implementing adapter commands or changing setup workflows.
- `compaction-anchor.md`
  - Description: Deterministic task-orientation preservation across compaction — session-namespaced file-backed anchor KV, lifecycle, staleness-as-id-check, shaping view, and resume rule.
  - Read If: Changing compaction shaping, session resume, or anchor lifecycle.
- `cache-step-telemetry.md`
  - Description: Cross-harness `cache-step` receipt schema, canonical baseline/prefix semantics, hydration isolation, offline `telemetry harvest` contract and DSH surface rules, and Phase 5 consumption/calibration rules (per-session fits, OpenCode `history` attribution limits).
  - Read If: Implementing or changing `cache-step` telemetry, `CacheStepReceipt` validation, `telemetry harvest` session harvesters, or running offline cache replay/attribution.
- `index-staleness.md`
  - Description: Structural-drift detection for the Project Index — stamp fields, structural hash definition, Helper stamp/lint behavior, preamble warning limits, and non-goals.
  - Read If: Implementing or changing index stamping, staleness warnings, or the stamp/lint workflow.
- `privacy-redaction.md`
  - Description: Runtime redaction contract — no tool output places a machine-shaped secret into a turn, render-time-only scrub surfaces, raw local surfaces, policy shape and merge, failure semantics, and non-goals.
  - Read If: Implementing or changing any model-bound output, the redact policy, or redaction failure behavior.
- `opencode-v2/implementation.md`
  - Description: Default OpenCode V2 binding — installation aliases, global local-build installation, context-hook injection, commands, RPC-backed TUI status, and native update.
  - Read If: Implementing or changing the OpenCode V2 adapter.
- `pi/implementation.md`
  - Description: Pi binding (Tier 1) — synthetic-message injection, context management with shaped compaction, per-session and cross-session recall, commands, footer status, and native package updates.
  - Read If: Implementing or changing the Pi adapter.
- `codex/implementation.md`
  - Description: Codex binding (Tier 2, memory only) — lifecycle-hook persisted injection, the immutability exception, skills for commands, hook trust, and marketplace installation.
  - Read If: Implementing or changing the Codex adapter.
- `deepseek/implementation.md`
  - Description: DeepSeek Harness binding — system-prompt assembly injection, commands, Web indicator, and profile installation.
  - Read If: Implementing or changing the DeepSeek Harness adapter.
- `claude-code/implementation.md`
  - Description: Claude Code binding (Tier 2, memory only) — Helper-subprocess compose injection, spawn rewriting, command skills, and marketplace installation.
  - Read If: Implementing or changing the Claude Code adapter.
- `claude-code/upstream-vcc.md`
  - Description: Tier-1 path when upstream VCC is installed alongside the Claude Code adapter — detection signal, VCC-aware preamble behavior, Codex transfer status, and open questions. No implementation scheduled.
  - Read If: Promoting Claude to Tier 1, changing VCC detection or coexistence behavior, or porting the pattern to Codex.

### `guides/`

- `effect.md`
  - Description: Effect v4 and effect-smol source, implementation, and testing guidance.
  - Read If: Working with Effect v4 or effect-smol TypeScript code.
- `claude-code/`
  - Description: Claude Code porting guides — injection surfaces, settings hooks, commands/skills, packaging, installation pathways, and the in-process mod API.
  - Read If: Planning or implementing the VCC Brain Claude Code adapter.
- `codex/`
  - Description: Codex host, plugin, hook, skill, and context research plus archived Web-surface notes.
  - Read If: Researching or implementing a Codex integration.
- `deepseek/`
  - Description: DeepSeek Harness research on runtime, preamble injection, commands, installation, and validation.
  - Read If: Planning or implementing the DeepSeek Harness adapter.
- `opencode-v2/`
  - Description: Canonical OpenCode plugin, hook, session, TUI, and installation guides, targeting V2.
  - Read If: Researching or implementing an OpenCode integration.
- `pi/`
  - Description: Pi extension authoring, injection semantics, and package installation guides.
  - Read If: Porting the VCC Brain plugin to Pi or researching Pi extensions or packages.

### `references/`

- `effect-smol/`
  - Description: Locally installed, Git-ignored Effect v4 reference source tree used by the Effect guide.
  - Read If: Verifying Effect APIs, examples, tests, or source conventions.
