# Review artifact — Pi parity sections for refresh and nudges (2026-12-08)

## Scope (this session)

- `docs/harnesses/pi.md` — new `Preamble Refresh` section (per-context-event evaluation, fingerprint change gate, no generation counter / always-pass cold-cache gate, size floor with post-compaction one-shot bypass, receipts, fail-loud config) and new `Brain Updates` section (completed-call counting with own-tool exclusion, one-shot non-cached reminder, baseline reset, per-agent maintenance gating, fail-loud config).
- `README.md` — Context Management bullet gains the Pi link (to the existing `#compaction` section, where Pi's trim/compact story lives); Refresh and Nudges bullets switch from OpenCode-only "How it works" to OpenCode · Pi links.
- No product code touched.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: section shape and config-example style mirror the file's existing sections |
| pattern-guardian | n/a (inline) | reported | Clean: claims sourced from `packages/pi/src/refresh.ts` header comments and `brain-config.ts` defaults; no OpenCode wording copied where Pi deviates |
| code-reviewer | n/a (inline) | reported | Clean: floor/bypass, own-tool exclusion, one-shot reminder, and throw-on-invalid all match source |

## Verification

- `bun run lint:md` → 0 issues in 120 files.
- Docs-only batch: full code gate N/A.

## Parked

- DeepSeek has the same gap for refresh/nudges: its guide documents both blocks only inside the config example (same gates as OpenCode) with no dedicated sections, so the README bullets link OpenCode only there too. Out of scope for this Pi-parity task.
