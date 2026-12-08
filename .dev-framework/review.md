# Review artifact — user docs for per-agent preamble policy (2026-12-08)

## Scope (this session)

- `docs/harnesses/opencode-v2.md` — new `Per-Agent Preamble Policy` subsection: optional `agents` block, agent-ID identity, `default` entry, `memoryContext`/`maintenance`/`guidance`/`guidanceFiles` semantics, 8000-char cap, project-config vs plugin-options placement, warn-once fallback.
- `docs/harnesses/deepseek.md` — same subsection with preset-name → `main`/`subagent` identity and project-config placement.
- `docs/harnesses/pi.md` — same subsection with `main`/`subagent` session-class identity, `vcc-brain` object in `~/.pi/agent/settings.json`, and throw-at-startup (not warn-and-fallback) invalid-block behavior.
- `README.md` — one feature-description paragraph under How VCC Brain Works linking the three harness anchors, plus one bullet in the `#### Features` list in matching house style.
- No product code touched.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: `###` headers, backticks for keys/paths, no tables, single-line prose matching file conventions |
| pattern-guardian | n/a (inline) | reported | Clean: subsections mirror each doc's existing config-source language (project-file-wins, flat blocks, settings.json object); anchor links match existing `[Pi](...#compaction)` style |
| code-reviewer | n/a (inline) | reported | 1 accuracy item checked and confirmed: Pi throws on invalid block (`brain-config.ts` rethrows parse failure) vs warn-and-fallback on the other two — documented as stated |

## Verification

- `bun run lint:md` → 0 issues in 120 files.
- Docs-only batch: full code gate N/A (no product code changed).
