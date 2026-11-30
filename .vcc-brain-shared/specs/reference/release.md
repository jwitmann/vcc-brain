# Adapter Release Checklist

End-to-end requirements for shipping a VCC Brain adapter package. `implementation.md` defines the adapter contract; this defines everything else required to reach a published, documented, installable release. Read both before starting any adapter. This checklist covers contributor work only; versioning, publishing, and Helper releases are handled by a maintainer.

## Package

- Adapter contract satisfied per `implementation.md` and `specs/<harness>/implementation.md`.
- `packages/<pkg>/package.json`: `@jwitmann/vcc-brain-<pkg>` name, `exports`, `files`, peer dependencies, `prepack` build, `publishConfig.access: public`, harness metadata, license, repo directory.
- `tsconfig.check.json` so `bun run check packages/<pkg>` works; tests in `packages/<pkg>/test/`.
- Build script plus root `build:<pkg>` script.
- `packages/<pkg>/README.md` — required before publishing; npm renders it as the package page. Mirror the Codex README shape: what it is, install, verify, commands, update, link to `docs/harnesses/<harness>.md`.

## Helper

- `vcc-brain-helper install <harness>` command with CLI registration and tests.
- Modify helper package `README.md` to add new harness installation command.
- Update `packages/helper/src/templates/project/shared-readme.ts` install block: add the new harness and keep ordering in sync with the root `README.md` harness table.

## Documentation

- `docs/harnesses/<harness>.md`: install, verify, commands, update, troubleshooting.
- Root `README.md`; `docs/troubleshooting.md` entry.
- Shared index: `.vcc-brain-shared/index/<pkg>.md` subindex (quote frontmatter descriptions starting with `@`), main index package listing and architecture sentence.

## Validation

- `bun run check` (also run by `scripts/release.sh` before any version bump) runs format, `lint`, `lint:md`, `lint:dup`, typecheck, and tests. All stages must pass.
- `lint:dup` is jscpd over `packages/` at threshold 0 (`minTokens: 150`, `.jscpd.json`). Shared harness logic belongs in `@jwitmann/vcc-brain-core`, not copied per adapter; a clone finding means extract, not exclude.
- `**/*.md` is excluded from duplication detection: per-harness skill and README prose necessarily mirrors the same command semantics and cannot share source (each adapter ships its own files).

## Release Automation

- `scripts/publish-<pkg>.sh` and `.github/workflows/publish-<pkg>.yml` mirroring the Codex pipeline, plus root `publish:<pkg>` script. The workflow must build the GitHub release body with `scripts/release-notes.sh` (`--notes-file`), never `--generate-notes`. A maintainer executes the actual release.
