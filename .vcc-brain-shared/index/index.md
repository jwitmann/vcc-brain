---
description: VCC Brain monorepo architecture and package navigation
read_if: Working anywhere in the committed VCC Brain project
tree_hash: fc939e5da1379353d8576b249205eef15a15b6f2a154fc3d71a94641b3a6ea85
stamped_at: "2026-12-02T14:09:22.953Z"
stamped_commit: 304caf277d94acf23a3c948521cf7e394c8d07a3
---

# Shared Project Index

## Guidelines

- Index all files and directories covered by this index.
- If a directory is large or low-value, only index the directory; do not list every file.
- Split packages/modules into dedicated subindex files if large and contains non-core details.
- For each entry, provide a concise description of contents; do not provide descriptions for generic files like package.json or configs: describe with "Ditto".
- **Maintain when project files or layout change.**

## Architecture

- VCC Brain is a Bun and TypeScript monorepo for durable context and agent-driven development on coding-agent harnesses.
- The read-only core runtime supplies shared models and preamble rendering, the helper CLI owns harness installation plus deterministic setup and validation, and thin harness adapters bind those capabilities. Unqualified OpenCode means V2; V1 ships nothing and keeps no package or source directory.
- The workspace, core runtime, preamble renderer, helper CLI, OpenCode integration, Pi integration, Codex plugin packaging, DeepSeek Harness adapter, Claude Code adapter, and Helper-managed Kiro installation are implemented.

## Project Index

### `packages/` - Workspace packages

- [`claude-code/`](claude-code.md) - Claude Code mod adapter with Helper-rendered main-agent and subagent preamble injection.
- [`core/`](core.md) - Private harness-agnostic runtime for memory loading, shared models, and preamble generation.
- [`codex/`](codex.md) - Codex plugin package with local marketplace installation infrastructure.
- [`deepseek/`](deepseek.md) - Published DeepSeek Harness Host plugin and installable bundle package.
- [`helper/`](helper.md) - Published harness installation, explicit upgrade, setup, status, guide, Git, and Project Index lint CLI.
- [`opencode-v2/`](opencode-v2.md) - Default OpenCode adapter: context-hook preamble injection, VCC Brain commands, and RPC-backed TUI status.
- [`pi/`](pi.md) - Published Pi extension adapter package.

### `references/` - Git-ignored third-party source references

- [`effect-smol/`](effect-smol.md) - Locally installed Effect v4 source tree used to verify implementation and testing patterns.

### `reference/` - Git-ignored harness and library source clones

Indexed by subindexes under `index/harnesses/`; clone the upstream repository to `reference/<repo-name>` to use them:

- [`harnesses/codex.md`](harnesses/codex.md) - OpenAI Codex CLI source map: hooks, plugins, skills, trust, session identity.
- [`harnesses/pi.md`](harnesses/pi.md) - Pi agent monorepo map focused on the coding-agent extension system.
- [`harnesses/deepseek-harness/`](harnesses/deepseek-harness/overview.md) - DeepSeek Harness reference monorepo: runtime, plugins, and distribution maps.
- [`harnesses/claude-code/docs.md`](harnesses/claude-code/docs.md) - Official anthropics/claude-code repository map: plugin examples, mod/plugin engine TypeScript API, and configuration examples.
- [`harnesses/opencode-v2/`](harnesses/opencode-v2/monorepo.md) - Canonical OpenCode source map, tracking V2 dev; entry point for focused subindexes.
- [`opentui.md`](opentui.md) - OpenTUI Solid JSX runtime and renderer reference for the OpenCode V2 TUI.

### Repository root

- `README.md` - Product positioning, installation, agent-assisted setup, everyday workflow, command reference, and documentation entrypoint.
- `CONTRIBUTING.md` - Contributor requirements: use VCC Brain and maintain the shared brain.
- `docs/getting-started.md` - New-user onboarding and usage guide: mechanisms, setup, daily use, directing the agent, and Brain review.
- `docs/comparison.md` - Public comparison of VCC Brain against snippet-capture, RAG, CRUD-tool, and compression memory plugins.
- `docs/harnesses/` - Per-harness guides (OpenCode 2, OpenCode 1, Pi, Codex, Claude Code, DeepSeek Harness, Kiro): install command, verification, commands, updates, and harness-specific troubleshooting.
- `docs/architecture.md` - User-facing Brain, partition, catalog, Project Index, deterministic loading, failure, and OpenCode architecture.
- `docs/troubleshooting.md` - User-facing installation, status, lint, memory-check, repair, Git, Shared, harness update, and support guidance.
- `docs/assets/banner.jpeg` - VCC Brain README banner.
- `docs/assets/getting-started.jpeg` - Text-only VCC Brain banner for the onboarding guide.
- `docs/assets/change-the-loop.png` - README agent-loop promo graphic.
- `LICENSE` - BSD 3-Clause repository license.
- `.github/workflows/ci.yml` - Frozen-install workspace quality checks.
- `.github/workflows/publish-helper.yml`, `.github/workflows/publish-opencode-v2.yml`, `.github/workflows/publish-pi.yml`, `.github/workflows/publish-codex.yml`, `.github/workflows/publish-claude-code.yml`, `.github/workflows/publish-deepseek.yml` - Independent tag-driven npm provenance publishing and GitHub releases.
- `.githooks/pre-commit` - Repository hook that reports quality checks and fixes formatting failures.
- `.githooks/commit-msg` - Commit-message hook requiring an area for `feat` commits.
- `scripts/check.sh` - Full-workspace or package-scoped validation runner.
- `scripts/install-opencode.ts`, `scripts/install-opencode.test.ts` - Self-contained V2 development build and Helper linking, global JSONC-preserving local-directory registration, and installation coverage.
- `scripts/install-pi.ts` - Persistently registers the built local Pi package through its absolute package-root path.
- `scripts/preview-codex.ts` - Self-contained local Codex preview: builds and links Helper, builds the plugin package, then registers the repository marketplace and installs or refreshes the local `jwitmann@vcc-brain-local` plugin.
- `scripts/preview-claude-code.ts` - Builds and links Helper, builds the Claude Code adapter, and launches Claude with the local package through `--plugin-dir`.
- `scripts/publish-helper.sh`, `scripts/publish-opencode-v2.sh`, `scripts/publish-pi.sh`, `scripts/publish-codex.sh`, `scripts/publish-claude-code.sh`, `scripts/publish-deepseek.sh` - Preflight-validated package check, build, version, lockfile, commit, tag, and atomic push release automation; accepts semantic bump names, `X.Y.Z`, or `vX.Y.Z`. Claude Code also synchronizes its plugin manifest version.
- `scripts/resolve-publish-version.sh`, `scripts/resolve-publish-version.test.ts` - Shared semantic bump resolution and focused validation coverage for package releases.
- `scripts/publish-all.ts`, `scripts/publish-all.test.ts` - Bun-shell six-package publishing through one version commit and PR and individual same-commit tags, Helper last; existing CI workflows validate and publish.
- `biome.json`, `tsconfig.json`, `vitest.config.ts` - Workspace formatting, typechecking, and test configuration.
- `.opencode/opencode.json` - Ignored project-local config from the retired V2 preview flow; existing files are not removed by global local-build installation.
- `.agents/plugins/marketplace.json` - Local Codex marketplace entry for installing the workspace plugin package during development.
- `.claude-plugin/marketplace.json` - Static Claude Code marketplace pointing to the published npm adapter package.
- `package.json`, `bun.lock` - Bun workspace metadata and locked dependencies; OpenCode build/install/publish commands target V2.
