# Review artifact — Pi cross-session recall docs (2026-12-08)

## Scope (this session)

- `docs/harnesses/pi.md` — new `Cross-Session Recall` section: `vcc-brain-search-sessions` / `vcc-brain-recall-session` semantics, project-plus-mutual-peers scope, `recall-cross index` warmup, local-only index with 30-day retention, `[no-recall]` opt-out, Helper-subprocess pathway with `VCC_BRAIN_HELPER_BIN` override, peers declaration example.
- `README.md` — Cross-Session Recall feature bullet gains the Pi link.
- No product code touched.

## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| style-enforcer | n/a (inline) | reported | Clean: mirrors the DeepSeek section's language and shape, Pi-only delta called out |
| pattern-guardian | n/a (inline) | reported | Clean: peers/retention/opt-out claims verified harness-independent in `packages/helper/src/commands/recall-cross/peers.ts`; Pi pathway per `specs/pi/implementation.md` |
| code-reviewer | n/a (inline) | reported | Clean: no behavior claims beyond spec + helper source |

## Verification

- `bun run lint:md` → 0 issues in 120 files.
- Docs-only batch: full code gate N/A.
