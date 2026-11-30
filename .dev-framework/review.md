# Peer Review — Framework Template Refresh (0.5.x → 1.14.0 bundle)

Date: 2026-11-30
Scope: this session's `dev_framework_update` refresh only — 6 deployed template files overwritten verbatim from the `opencode-dev-framework@1.14.0` registry bundle. No product code, no config, no vcc-brain package changes. Prior sessions (jscpd gate `e5d69d8`, release `897f4de`) are out of scope and not re-run.

## Changed files (full paths)

Fork-local, git-ignored, applied verbatim (no hand edits):

- `.opencode/agents/code-reviewer.md` — dropped `name:` frontmatter; added `permissions` denying `edit` + `shell` (read-only reviewer).
- `.opencode/agents/pattern-guardian.md` — same shape: dropped `name:`, deny `edit` + `shell`.
- `.opencode/agents/style-enforcer.md` — same shape: dropped `name:`, deny `edit` + `shell`.
- `.opencode/agents/test-grounder.md` — dropped `name:`; denies `edit` only (keeps `shell` so it can run tests).
- `.opencode/skills/project-config/SKILL.md` — step 1 gains the formatting-split paragraph: on OpenCode flag a missing `formatter` in `opencode.json` when formatter tooling exists (plugin defers, never formats itself); on DSH nothing to flag (adapter runs the project formatter).
- `.dsh/skills/project-config/SKILL.md` — identical mirror of the above (verified byte-identical before and after).

`.dev-framework.yml` untouched (user config, not a shipped template).

## Review battery

Docs-only change (markdown, no product code): full specialist battery not applicable per the docs cadence. Scope is the 6 files above; verification is `lint:md` plus the update tool's own stamp.

| Check | Scope | Outcome |
|-------|-------|---------|
| `bun run lint:md` | repo-wide, 118 files (covers all 6 changed) | 0 issues |
| `dev_framework_update` re-run | deployment vs bundled templates | `templates current` (15/15) |
| copy fidelity | deployed vs `/tmp` bundle copies | verbatim; DSH mirror byte-identical to opencode skill |

## Findings and resolutions

No findings. The 4 agent diffs are a uniform upstream shape (frontmatter `name:` removal + read-only permissions, with test-grounder's edit-only denial preserving its ability to execute tests). The skill diff is one additive paragraph with no behavioral impact on this repo's config. Nothing was cherry-picked or reworded, so there is no local deviation to review.

## Notes (no action)

- Template provenance: `opencode-dev-framework-1.14.0.tgz` from the npm registry; the `0.5.0` number cited mid-session came from an opencode plugin-cache directory name (`~/.cache/opencode/npm/`), not a verified installed-framework version — corrected here. No vcc-brain package versions involved (helper 1.15.2 / opencode-v2 2.9.2 / pi 1.6.2 / deepseek 0.8.2 are a separate lineage; numbering proximity is coincidence).
- The `name:` frontmatter removal is upstream's change; opencode resolves agent identity from the filename, no local rename needed.
- Bundle extraction leftovers in `/tmp` (`package/`, tarball) are outside the repo and untracked.
