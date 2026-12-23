# Coexistence With Foreign Compaction Engines

Last Updated: December 23, 2026

How adapters share the compaction seam with a foreign View-oriented Conversation Compiler engine. One session has exactly one compactor: two checkpoint stores produce incompatible pointer shapes and the agent calls the wrong recall. Ownership is detected, never declared.

## Detection Over Declaration

No adapter takes a mode value, flag, or option naming the foreign engine. There is no `contextManagement.mode` key on any adapter: detection alone governs ownership, so there is nothing to declare. A stale `mode` key left in an existing config is an unknown key and is ignored.

Each adapter detects the foreign engine through that engine's own artifacts:

- Pi watches for the foreign engine's settings file beside the agent directory (`pi-tuck.json` means holster the override).
- OpenCode lists loaded plugins and tools at setup, with a deferred one-shot re-check on first session activity for engines that load late. Plugin entries with `state.status === "failed"` are skipped. It recognizes VCC only by declared engine identity or tools: exact `plugin.id` `"opencode-vcc-compaction"`, package `source.type: "package"` `source.target` equal to `"opencode-vcc-compaction"` or starting with `"opencode-vcc-compaction@"`, or `EXTERNAL_RECALL_TOOL_NAMES` (`vcc-recall`, `vcc-search`, `vcc_recall`, `vcc_search`). Local filesystem paths and folder names are never matched: `opencode-vcc-port` is a machine-local clone directory name on one machine, never a plugin or package identity, and is never supported.
- DeepSeek reads the installed compaction backend from the profile layer (`dsh-compaction-vcc` versus the basic backend); the host arbitrates, so there is no fight to resolve.

A sentinel convention covers engines with no detectable artifact: the foreign engine's own marker file in the agreed location means it owns the seam. The marker is always the engine's file, never a contextManagement value the user sets. Detection is fail-closed and load-order-limited; explicit user intent through a marker wins over inference.

## Holster Rule

When a foreign engine owns the seam, the adapter disables its own pressure compaction scheduling and compaction-hook prompt shaping and keeps the rest on per harness: preamble injection, preamble refresh, brain updates, and TRIM stay on, and OpenCode also keeps `compactOnComplete` (`task-complete`) compaction requests forwarded (which run as host `manual` compactions shaped by the owning engine). Session-scoped recall/search tool registration follows each adapter's store shape (OpenCode never registers per-session checkpoint recall tools in any mode — `vcc-brain-read_omitted` recovers only Brain-trimmed omission handles — and removes `vcc-brain-anchor` on stand-down so exactly one checkpoint compaction and recall owner remains; Pi keeps its pointer mappings, which address foreign checkpoints by construction). The adapter registers no competing compactor and never cancels the foreign engine's work. `compactOnComplete` requests use `session.compact` and remain enabled alongside `opencode-vcc-compaction` on OpenCode.

## Receipts

Adapters that produce compaction receipts attribute each landed compaction to the engine that produced it (`vcc` for VCC compiler backends such as `dsh-compaction-vcc` or legacy override receipts, `shaped` for prompt-shaped host summaries, `unknown` where backend provenance is unavailable). On OpenCode in coexistence, Brain's compaction hook stands down and writes no compaction receipts; attribution belongs to the owning engine and host log.

## Scope

This contract governs the compaction seam only. Preamble injection, refresh, brain updates, TRIM (with `read_omitted`/`prune` recovery of Brain-trimmed payloads), and cross-session recall are Brain behavior that stay on under coexistence per harness (TRIM exists on OpenCode and Pi; DSH has no trim by host contract). Per-session checkpoint recall follows each harness's rule above: on OpenCode it never belongs to Brain and belongs to VCC's `vcc_recall`/`vcc_search` (standalone `opencode-vcc-compaction` or owning VCC engine in coexistence); on Pi it follows Pi's pointer-mapping rule above.
