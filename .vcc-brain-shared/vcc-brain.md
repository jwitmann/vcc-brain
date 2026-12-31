# Shared VCC Brain Instructions

## Overview

You are working directly on the VCC Brain project. VCC Brain turns agent work into lasting project knowledge. Tier 1 adapters (OpenCode V2, Pi, DeepSeek Harness) carry the full system; Codex and Claude Code are Tier 2 memory-only bindings.

The Bun/TypeScript monorepo has seven workspace packages:

- `@jwitmann/vcc-brain-core` — private, harness-agnostic runtime loading and preamble generation
- `@jwitmann/vcc-brain-helper` — published setup, filesystem, Git, status, guide, and lint CLI
- `@jwitmann/vcc-brain-opencode-v2` — OpenCode server, RPC, and TUI plugin adapter
- `@jwitmann/vcc-brain-pi` — published Pi extension adapter
- `@jwitmann/vcc-brain-deepseek` — published DeepSeek Harness Host plugin and bundle adapter
- `@jwitmann/vcc-brain-codex` — Codex CLI and Desktop plugin package
- `@jwitmann/vcc-brain-claude-code` — Claude Code mod package

Runtime code uses portable Node APIs. Bun owns workspace management, dependency installation, building, and tests.

## Core Philosophy

- Keep harness plugins thin so new harnesses stay cheap to add and maintain.
- Put shared logic in `@jwitmann/vcc-brain-core`.
- Put filesystem and install work in `@jwitmann/vcc-brain-helper`, not in plugins.
- Prefer **agent-driven** flows for complex work such as setup; the harness only injects context and thin UI.
- Treat harness-only extras (for example the OpenCode TUI status icon) as optional sugar, not core behavior.

## Project Rules

- Use `bun run test [optional: packages/<package>]` for tests.
- Use `bun run check [optional: packages/<package>]` as a master command for formatting, linting, typechecking, and testing.
  - This command will report formatting errors but also automatically format files. Only fix linting errors; formatting is automatically applied.
- Use `<type>(<area>): <summary>` for development commit messages, for example `feat(pi): add preamble injection`.
- Name development branches `<type>/<short-kebab-description>` (for example `fix/opencode-v2-status`), matching the repository's PR branch convention. Use the relevant change type such as `fix`, `feat`, `docs`, or `chore`.

### Verification and completion

- Start from the current workspace and restate the user's original question before investigating or answering. Do not switch repositories based only on an earlier session reference.
- Use `bun run test` (unit project only) or `bunx vitest run <files>` for this repository. Do not substitute `bun test`. The fsync-heavy recall-sqlite project is excluded from the routine path: run it via `bun run test:sqlite` when touching recall-cross code, and via `bun run test:all` for full coverage.
- For direct lint and formatting invocation, use `./node_modules/.bin/biome` and `./node_modules/.bin/markdownlint-cli2` rather than global installations or `npx`; project scripts remain the normal entry points.
- Iterate with the narrowest useful test files. Run `SKIP_SQLITE=1 bun run check` once on the final tree for routine verification (unit suite only), and the unskipped full `bun run check` before a release or after touching recall-cross code. Save the log and read the exit code from the command itself rather than a pipeline.
- JSX test mocks must cover both `jsx`/`jsxs` and `jsxDEV`: CI selects the JSX development runtime, while a shell that exports `NODE_ENV=production` selects the production runtime. Run test commands with `NODE_ENV=test` when validating JSX tests.
- Re-run the full check only after another product edit. A previous PASS does not cover later edits.
- After the last product edit, rewrite `.dev-framework/review.md` to cover every changed file, then run `bun run lint:md` before attempting completion.
- Do not overlap full-suite runs or announce completion while validation or the framework gate is still running.
- Commit only after final verification and the review battery are green.
- Before proposing installation or deployment, inspect the existing reference wiring. Local build output and npm-installed copies are different deployment paths.

## Code Style

- Write extensible, maintainable, efficient, and strictly typed code.
- Prefer `const` over `let`.
- Place operators on the next line when splitting expressions.
- Avoid default and optional function arguments; require callers to pass explicit `null` or `undefined`.
- Prefer explicit `null` over optional class or interface fields.
- Prefer returning typed objects over throwing generic errors.
- Use clear, descriptive, short names and avoid abbreviations unless a full name would be unwieldy.
- Add comments only when necessary and never remove existing comments without approval.
- Keep one source of truth and avoid speculative properties, configuration, or compatibility behavior.
- Do not create barrel files (`index.ts` re-export hubs) unless explicitly asked.
- Proactively identify useful simplifications or correctness improvements without expanding scope.

## Documentation Style

- Prefer declarative wording in documents and instruction files. Use imperatives for workflow steps or procedures that require explicit actions.
- Documentation is English-only; do not add translated mirrors.
- Use H3 headings or below in public documents; H2 headings are disallowed.

- Use backticks for code formatting.
- Use bold only for important keywords or requirements, not list labels or headers.
- Do not use Markdown tables or box-drawing diagrams.
- Do not hard-wrap Markdown prose at a column limit
- Keep brain documents short and concise; split long documents with explicit links when useful.
- Keep specifications focused primarily on expected behavior and current scope.

## Harness Adapters

Unqualified OpenCode support, development, and reference guidance target V2. OpenCode V1 is not supported: no V1 package, adapter, or install route ships.

Follow this workflow in order when implementing a harness adapter:

1. Research the harness. If source code is available, clone it to `reference/<repo-name>` (Git-ignored) and add subindexes for the clone to the Shared Project Index under `index/harnesses/`.
2. Create guides under `.vcc-brain-shared/guides/<harness>/` following the [harness guide standard](./specs/reference/guides.md), based on the official documentation and, when available, the cloned source code. Cite real file paths from a clone as `<reference>/<repo-name>/...`.
3. Read the adapter contract in `.vcc-brain-shared/specs/reference/implementation.md` and the other harnesses' `implementation.md` documents, then determine the implementation pathway for the target harness.
4. Implement the adapter, recording the binding and any deviations in `.vcc-brain-shared/specs/<harness>/implementation.md`.
5. Use `.vcc-brain-shared/specs/reference/release.md` as the checklist for package shape, Helper integration, and documentation.

After implementing or changing adapter behavior, update the relevant shared `implementation.md` and guide documents, including their `Last Updated` dates.

## Shared Policy

- Publish repository-wide instructions and the main project index in this partition.
- Publish open source harness reference code indexes in this partition.
- Publish publicly available harness guides in this partition.
