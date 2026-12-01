# Claude Code Upstream VCC Path

Last Updated: December 1, 2026

This document records the Tier-1 option for the Claude Code adapter when the operator has installed upstream VCC ([lllyasviel/VCC](https://github.com/lllyasviel/VCC), the View-oriented Conversation Compiler; paper [arXiv:2603.29678](https://arxiv.org/abs/2603.29678)). The adapter itself stays Tier 2 memory-only; upstream VCC owns the compaction seam, and the adapter gains VCC-aware guidance around it. No implementation is scheduled: Claude is not run or verifiable here, so this is a design record for the session that promotes Claude to Tier 1.

### Current ceiling

The Claude Code binding is Tier 2 memory-only (see `implementation.md`): Helper-subprocess preamble composition, command skills, no compaction shaping, no recall tools. The standing claim that deterministic compaction "cannot be built there" is about the adapter's own seam, not about skill-based engines: upstream VCC proves a skill-only compiler works on this host, with `conversation-compiler`, `readchat`, `recall`, and `searchchat` skills plus a `/compact` → `/recall` discipline.

### Upstream mechanism

Upstream VCC lexes, parses, and compiles the Claude Code JSONL transcript into full, UI, adaptive, and transposed views sharing one line-number coordinate system, and restores them through agent-invoked skills. It preserves transcript; it does not distill conclusions. That gap is the adapter's value-add: VCC restores detail, the Brain holds decisions.

### Detection signal

Detection follows the [coexistence contract](../reference/coexistence.md): detection over declaration, no mode key. The Helper checks for upstream VCC's own artifacts at preamble-render time: the `conversation-compiler`, `readchat`, `recall`, and `searchchat` skill directories under `~/.claude/skills` and the project-level `.claude/skills`. Minimum positive signal is `recall` plus `searchchat` present. A renamed skill misses detection and the adapter stays memory-only; that fail-closed miss is accepted, matching late-loading engine behavior. Re-check timing (render-time once per process versus refresh re-check for mid-session installs) is undecided; see open questions.

### Behavior when detected

All behavior is preamble, so the Tier-2 architecture holds with no host changes. When detection is positive, the rendered preamble carries a "VCC detected" section directing the agent to use the `/compact` → `/recall` combo as the standing procedure, route history questions to `/searchchat` first and vcc-brain cross-session recall second, and write durable findings to the Brain before compacting so conclusions survive even where transcript detail does. The adapter builds no competing recall index and no transcript compiler of its own; under the holster rule the seam belongs to upstream VCC. Landed compactions attribute engine `vcc` in receipts, keeping recall honest about foreign cuts.

### Non-goals

No transcript compiler, no recall index, no mode or config key naming the foreign engine, and no change to the mod bundle's injection pathway. Preamble injection, commands, and Helper installation behave exactly as `implementation.md` specifies in both detected and undetected states.

### Codex transfer

The pattern transfers; the signal does not. Detection over declaration, the holster rule, and `vcc`-engine receipts apply unchanged to the Codex adapter, and a Codex-side engine would be governed by the same coexistence contract. But upstream VCC targets the Claude Code JSONL transcript shape, and no Codex-side port exists, so the Codex adapter has nothing to detect today and stays memory-only. Codex-specific caveats (hook-trust gate, no `SubagentStart` block, the `resume`/`fork` reinjection gap recorded in `../codex/implementation.md`) are orthogonal and stay as-is. If a Codex-side VCC-like engine appears, record its artifacts and routing in a Codex-side companion to this document.

### Open questions

- Skill locations on Claude Desktop versus CLI, and whether installs ever land outside the two checked roots.
- Render-time versus refresh re-check for mid-session upstream installs.
- Recall routing priority between `/searchchat` and vcc-brain cross-session recall once both are live against real history.
- Live verification needs a Claude install with upstream VCC present plus a logged-in provider; none exists in this environment.
