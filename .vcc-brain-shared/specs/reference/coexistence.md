# Coexistence With Foreign Compaction Engines

Last Updated: December 1, 2026

How adapters share the compaction seam with a foreign View-oriented Conversation Compiler engine. One session has exactly one compactor: two checkpoint stores produce incompatible pointer shapes and the agent calls the wrong recall. Ownership is detected, never declared.

## Detection Over Declaration

No adapter takes a mode value, flag, or option naming the foreign engine. The legacy `contextManagement.mode: "vcc"` value is parsed for backward compatibility and behaviorally ignored everywhere (harmless): it changes nothing, and detection alone governs ownership. Existing configs keep parsing and behave as full mode.

Each adapter detects the foreign engine through that engine's own artifacts:

- Pi watches for the foreign engine's settings file beside the agent directory (`pi-tuck.json` means holster the override).
- OpenCode lists loaded plugins and tools at setup, with a deferred one-shot re-check on first session activity for engines that load late.
- DeepSeek reads the installed compaction backend from the profile layer (`dsh-compaction-vcc` versus the basic backend); the host arbitrates, so there is no fight to resolve.

A sentinel convention covers engines with no detectable artifact: the foreign engine's own marker file in the agreed location means it owns the seam. The marker is always the engine's file, never a contextManagement value the user sets. Detection is fail-closed and load-order-limited; explicit user intent through a marker wins over inference.

## Holster Rule

When a foreign engine owns the seam, the adapter disables its own compaction scheduling and shaping and keeps everything else: preamble injection, preamble refresh, brain updates, and trim stay on, since none of those are the seam. Session-scoped recall/search tool registration follows each adapter's store shape (OpenCode unregisters its recall surface so exactly one remains; Pi keeps its pointer mappings, which address foreign checkpoints by construction). The adapter registers no competing compactor and never cancels the foreign engine's work.

## Receipts

Every adapter attributes each landed compaction to the engine that produced it (`vcc` for its own verbatim checkpoint, `shaped` or `unknown` otherwise), so recall stays honest about foreign cuts. Attribution is by equality against the adapter's own override or by host-reported provenance, never by assumption.

## Scope

This contract governs the compaction seam only. Preamble injection, refresh, brain updates, trim, per-session recall over own checkpoints, and cross-session recall are Brain behavior independent of engine ownership and stay on in every mode.
