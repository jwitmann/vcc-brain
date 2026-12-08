# Review artifact — Pi/DeepSeek docs parity (2026-12-08)

## Scope (this session)

- `docs/harnesses/pi.md` — new `Cross-Session Recall` section (helper-subprocess pathway, peers scope, local-only index, 30-day retention, `[no-recall]` opt-out); new `Preamble Refresh` section (per-context-event evaluation, fingerprint gate, always-pass cold-cache gate, size floor with post-compaction bypass); new `Brain Updates` section (join-based call counting with own-tool exclusion, one-shot non-cached reminder, per-agent maintenance gating); new `Per-Agent Preamble Policy` section from the earlier pass; section order aligned to Compaction → Refresh → Nudges → Per-Agent → Recall → Update, matching the other two guides (content unchanged, blocks moved).
- `docs/harnesses/deepseek.md` — new `Preamble Refresh` section (assemble-hook evaluation, host cache-usage cold check, host-measured floor, post-compaction bypass); new `Brain Updates` section (tool/call + tool/result join counting, fingerprint-era baseline, best-effort receipts); new `Per-Agent Preamble Policy` section from the earlier pass.
- `README.md` — feature-list bullets for Context Management, Preamble Refresh, Brain-Update Nudges, Cross-Session Recall, and Per-Agent Preamble Policy now link every harness that ships the feature; one How-It-Works paragraph describing the per-agent policy.
- No product code touched in this session.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (docs-only cadence) | reported | Clean: `###` headers, backticks for keys/paths, no tables, prose matches each file's conventions |
| pattern-guardian | n/a (docs-only cadence) | reported | Clean: Pi claims sourced from `packages/pi/src/refresh.ts` + `brain-config.ts`; DSH claims from `packages/deepseek/src/refresh.ts` + `brain-updates.ts` + `config.ts`; no OpenCode wording copied where the adapter deviates |
| code-reviewer | n/a (docs-only cadence) | reported | Clean: floor/bypass, counting rules, fallback vs fail-loud behavior, and identity keys all match source |
| test-grounder | n/a (docs-only cadence) | N/A | Docs-only batch: no behavioral change, nothing to ground in tests |

## Verification

- `bun run lint:md` → 0 issues in 120 files (final tree, clean working tree).
