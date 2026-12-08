# Review artifact — DeepSeek parity sections for refresh and nudges (2026-12-08)

## Scope (this session)

- `docs/harnesses/deepseek.md` — new `Preamble Refresh` section (assemble-hook evaluation, fingerprint-move gate, host cache-usage cold check, host-measured floor from token meter, post-compaction bypass, receipts, warn-once fallback) and new `Brain Updates` section (tool/call + tool/result join counting, fingerprint-era baseline, one reminder per era, per-agent maintenance gating, best-effort receipts, warn-once fallback).
- `README.md` — Refresh and Nudges bullets gain the DeepSeek links; all five feature bullets now link every harness that ships the feature.
- No product code touched.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: section shape and config-example style mirror the file's existing sections |
| pattern-guardian | n/a (inline) | reported | Clean: claims sourced from `packages/deepseek/src/refresh.ts` and `brain-updates.ts` header comments plus `config.ts` defaults; no OpenCode wording where DSH deviates |
| code-reviewer | n/a (inline) | reported | Clean: gate order, bypass, join-counting, and fallback behavior all match source |

## Verification

- `bun run lint:md` → 0 issues in 120 files.
- Docs-only batch: full code gate N/A.
