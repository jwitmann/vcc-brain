// Deterministic instant-compaction for the Pi adapter: project the
// `session_before_compact` preparation messages (`AgentMessage`) into
// compiler nodes, compile them with the core VCC region compiler, and frame
// an override summary the host persists verbatim via the `compaction` hook
// result (`agent-session.js` honors `result.compaction` on both the manual
// and automatic paths). When the framed checkpoint is not smaller than the
// request it replaces, this module abstains (returns undefined) and the
// caller falls back to shaped model compaction — never a broken summary.
//
// Host contract notes (Pi 1.7.0 SDK, `.d.ts` + `agent-session.js`):
// - `preparation.messagesToSummarize: AgentMessage[]` are the messages to
//   discard; `preparation.firstKeptEntryId` is the already-computed cut
//   (no keepID scan like the OpenCode port's `pickKeepID`); the override
//   echoes both plus `preparation.tokensBefore`.
// - `preparation.previousSummary` carries the prior checkpoint separately —
//   it is NOT inside `messagesToSummarize` (the projection starts the
//   boundary after the previous compaction). It re-enters here as a
//   `compact-checkpoint` user node so the new summary compiles on top of
//   the old one, mirroring the OpenCode port's checkpoint re-entry.
// - `turnPrefixMessages` (split turns) are out of scope for this module;
//   the wiring round decides how they join the summarized set.

import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
  compileNoisePatterns,
  compileRegion,
  COMPILER_REV,
  DEFAULT_CHECKPOINT_FRAMING,
  DEFAULT_ELIDABLE_SOURCE_LABELS,
  DEFAULT_ELIDED_BODY_NOTE,
  DEFAULT_ELIDED_SOURCE_NOTE,
  DEFAULT_MEMORY_BLOCK_JOINER,
  DEFAULT_MEMORY_FILE_CLOSE,
  DEFAULT_MEMORY_MARKER_WINDOW,
  DEFAULT_MEMORY_ROLE_HEAD,
  DEFAULT_MEMORY_SNAPSHOT_MARKERS,
  DEFAULT_NOISE_PATTERNS,
  DEFAULT_SYSTEM_REMINDER_BODY_MARKERS,
  DEFAULT_SYSTEM_REMINDER_PROOF_WINDOW,
  estimateEntryTokens,
  frameCheckpoint,
  projectToolResultText,
  type CompileContentBlock,
  type CompileNode,
  type CompilerConfig,
  type CompileStats,
} from "@jwitmann/vcc-brain-core/context/compiler";
import type { RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

// Engine defaults: verbatim from the OpenCode port's DEFAULT_PLUGIN_CONFIG
// (itself from dsh-compaction-vcc@0.7.4 `src/index.js`). No Pi noise XML is
// known, so the pattern list stays empty while tag-unwrapping stays on.
export const DEFAULT_VCC_MAX_TOKENS = 8192;
export const DEFAULT_VCC_TEXT_TOKENS = 8192;
export const DEFAULT_VCC_USER_TEXT_TOKENS = 16384;
export const DEFAULT_VCC_TOOL_CALL_TOKENS = 128;
export const DEFAULT_VCC_TOOL_RESULT_EXCERPT_TOKENS = 256;

// Resolve the compiler config from engine defaults. Pi tool names need no
// key-field overrides today; unknown tools render name-only. Elision stays
// off and debug stays off; both ride config for future use. The recall
// guide names the operator tools (not bare `recall`/`search`): they are the
// agent-callable recovery surface on this host. `redactPolicy` scrubs the
// compiled checkpoint bodies: the summary replaces history in the model's
// view, so it is a model-read boundary like any other.
export function resolvePiCompilerConfig(redactPolicy: RedactPolicy | null): CompilerConfig {
  return {
    textTokens: DEFAULT_VCC_TEXT_TOKENS,
    userTextTokens: DEFAULT_VCC_USER_TEXT_TOKENS,
    toolCallTokens: DEFAULT_VCC_TOOL_CALL_TOKENS,
    toolResultExcerptTokens: DEFAULT_VCC_TOOL_RESULT_EXCERPT_TOKENS,
    maxTokens: DEFAULT_VCC_MAX_TOKENS,
    includeReasoning: false,
    stripNoiseXml: true,
    noisePatterns: compileNoisePatterns(DEFAULT_NOISE_PATTERNS),
    toolKeyFields: {},
    toolArgTools: [],
    hideTools: [],
    elideCheckpointInjectedBodies: false,
    elideSourceKinds: [],
    elideSourceLabels: DEFAULT_ELIDABLE_SOURCE_LABELS,
    memorySnapshotMarkers: DEFAULT_MEMORY_SNAPSHOT_MARKERS,
    memoryFileClose: DEFAULT_MEMORY_FILE_CLOSE,
    memoryBlockJoiner: DEFAULT_MEMORY_BLOCK_JOINER,
    memoryRoleHead: DEFAULT_MEMORY_ROLE_HEAD,
    memoryMarkerWindow: DEFAULT_MEMORY_MARKER_WINDOW,
    systemReminderBodyMarkers: DEFAULT_SYSTEM_REMINDER_BODY_MARKERS,
    systemReminderProofWindow: DEFAULT_SYSTEM_REMINDER_PROOF_WINDOW,
    elidedSourceNote: DEFAULT_ELIDED_SOURCE_NOTE,
    elidedBodyNote: DEFAULT_ELIDED_BODY_NOTE,
    framing: {
      ...DEFAULT_CHECKPOINT_FRAMING,
      recallGuide: PI_RECALL_GUIDE,
    },
    checkpointOrdinals: null,
    redactPolicy,
    debug: false,
    debugSink: null,
  };
}

// Stringify one tool-call's arguments for a one-liner: strings pass
// through, everything else JSON-encodes. Shared with recall-snapshot's
// cleaned projection (which stores the raw arguments object as `input`).
export function stringifyPiInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    const text = JSON.stringify(input);
    return typeof text === "string" ? text : String(input);
  } catch {
    return String(input);
  }
}
// Recall guide for the framed checkpoint. Split for line length; kept in
// parity with the OpenCode port's guide (same tool names, same rules).
const PI_RECALL_GUIDE =
  'RECALL: append-only log — nothing is lost. Current conversation only: `vcc-brain-recall` restores original content: type "seq", id "3-7"; '
  + '"result", id "3"; "checkpoint", id "1" (`[checkpoint N]` = dropped). `vcc-brain-search` finds by keyword in this conversation. '
  + "`vcc-brain-read_omitted` recovers trimmed tool output (`omitted-NNN`) only, never compaction. "
  + "`vcc-brain-search-sessions` / `vcc-brain-recall-session` are OTHER sessions only — never this one. "
  + "All five register together; if one seems missing re-list tools, never invent an execute/search workaround.";

// Project one Pi content part to a compiler block, or null to drop it.
// Empty text and unknown/missing part types drop the part rather than
// emitting an empty or invented block type.
//
// Vocabulary-tolerant by design: the same function serves raw AgentMessage
// parts (`thinking`, `toolCall` with `arguments`, `image`, raw tool-result
// content) and cleaned snapshot parts (`reasoning`, `tool-call` with
// `input`, `media`, the `{ type: "tool-result", result }` wrapper). Both
// spellings project identically, so snapshot seqs and checkpoint `(seq N)`
// pointers agree by construction — the OpenCode parity contract.
function toPiBlock(part: unknown): CompileContentBlock | null {
  if (!isRecord(part) || typeof part.type !== "string") return null;
  switch (part.type) {
    case "text": {
      const text = part.text;
      if (typeof text !== "string" || text.length === 0) return null;
      return { type: "text", text };
    }
    case "thinking":
    case "reasoning": {
      const thinking = part.thinking ?? part.text;
      if (typeof thinking !== "string" || thinking.length === 0) return null;
      return { type: "reasoning", text: thinking };
    }
    case "toolCall":
    case "tool-call": {
      const id = part.id;
      const name = part.name;
      return {
        type: "tool-call",
        id: typeof id === "string" ? id : "",
        name: typeof name === "string" ? name : "unknown",
        arguments: stringifyPiInput(part.arguments ?? part.input),
      };
    }
    case "image":
      return { type: "image" };
    case "media": {
      const mediaType = part.mediaType;
      return { type: typeof mediaType === "string" && mediaType !== "" ? mediaType : "media" };
    }
    case "tool-result": {
      const text = projectToolResultText(part.result);
      if (text.length === 0) return null;
      return { type: "text", text };
    }
    default:
      return { type: part.type };
  }
}

// Map one Pi AgentMessage to a compiler node, or null to skip it. Only the
// three live transcript roles (`user`, `assistant`, `toolResult`) map;
// system prompts, compaction/branch summaries, and extension custom roles
// never reach the summary (the prior checkpoint re-enters separately via
// `previousSummary`, and the host projection already excludes it from
// `messagesToSummarize`).
export function toPiCompilerNode(message: unknown, seq: number): CompileNode | null {
  if (!isRecord(message) || typeof message.role !== "string") return null;
  const content = message.content;
  if (message.role === "user") {
    if (typeof content === "string") {
      if (content.length === 0) return null;
      return { seq, message: { role: "user", content: [{ type: "text", text: content }] } };
    }
    if (!Array.isArray(content)) return null;
    const blocks: CompileContentBlock[] = [];
    for (const part of content) {
      const block = toPiBlock(part);
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    // A checkpoint compiled by a VCC-family engine re-enters as user text
    // carrying the checkpoint tags (the host replays the compaction summary
    // as plain text). Tag-pairing keeps prose that merely quotes one tag
    // from counting as a checkpoint: both tags are required.
    if (isTaggedCheckpointBlocks(blocks)) {
      return {
        seq,
        message: { role: "user", content: blocks, source: { kind: "compact-checkpoint" } },
      };
    }
    return { seq, message: { role: "user", content: blocks } };
  }
  if (message.role === "assistant") {
    if (!Array.isArray(content)) return null;
    const blocks: CompileContentBlock[] = [];
    for (const part of content) {
      const block = toPiBlock(part);
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    return { seq, message: { role: "assistant", content: blocks } };
  }
  if (message.role === "toolResult") {
    const text = typeof content === "string" ? content : projectToolResultText(content);
    if (text.length === 0) return null;
    // ToolResultMessage.toolCallId is required by the pi-ai wire type, so
    // the id-less fallback below is defensive only.
    const toolCallId = message.toolCallId;
    const blocks: CompileContentBlock[] = [{ type: "text", text }];
    if (typeof toolCallId === "string" && toolCallId !== "") {
      return { seq, message: { role: "tool", content: blocks, toolCallId } };
    }
    return { seq, message: { role: "tool", content: blocks } };
  }
  if (message.role === "tool") {
    // Cleaned snapshot shape: the tool result rides the `{ type:
    // "tool-result", result }` wrapper part. Same text projection as the raw
    // path above, so both spellings share the seq rule.
    if (!Array.isArray(content)) return null;
    const blocks: CompileContentBlock[] = [];
    for (const part of content) {
      const block = toPiBlock(part);
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    const first = content.find(part => isRecord(part) && part.type === "tool-result");
    const toolCallId = isRecord(first) ? first.id : undefined;
    if (typeof toolCallId === "string" && toolCallId !== "") {
      return { seq, message: { role: "tool", content: blocks, toolCallId } };
    }
    return { seq, message: { role: "tool", content: blocks } };
  }
  return null;
}

// Whether compiled text blocks carry a landed checkpoint: both core
// checkpoint tags must be present (see CHECKPOINT_OPEN_TAG).
function isTaggedCheckpointBlocks(blocks: readonly CompileContentBlock[]): boolean {
  let text = "";
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text.includes(CHECKPOINT_OPEN_TAG) && text.includes(CHECKPOINT_CLOSE_TAG);
}

// A message with its provenance for seq-stable recall mapping. The seq
// rule lives here once: checkpoint compilation and checkpoint-pointer
// mapping both walk through toPiSourcedNodes, so checkpoint `(seq N)`
// pointers and recall `(seq N)` selections name the same message.
export type PiSourcedMessage = {
  readonly entryId: string | null;
  readonly messageIndex: number;
  readonly message: unknown;
};

export type PiSourcedNode = {
  readonly seq: number;
  readonly node: CompileNode;
  readonly entryId: string | null;
  readonly messageIndex: number;
};

export function toPiSourcedNodes(sourced: readonly PiSourcedMessage[]): PiSourcedNode[] {
  const list = Array.isArray(sourced) ? sourced : [];
  const nodes: PiSourcedNode[] = [];
  for (const item of list) {
    const node = toPiCompilerNode(item.message, nodes.length + 1);
    if (node !== null) {
      nodes.push({
        seq: node.seq,
        node,
        entryId: item.entryId,
        messageIndex: item.messageIndex,
      });
    }
  }
  return nodes;
}

// Project the summarized messages into compiler nodes, assigning durable
// seqs (first summarized message = seq 1). Skipped messages consume no seq.
export function toPiCompactionNodes(messages: readonly unknown[]): CompileNode[] {
  const list = Array.isArray(messages) ? messages : [];
  return toPiSourcedNodes(
    list.map((message, messageIndex) => ({ entryId: null, messageIndex, message })),
  ).map(item => item.node);
}

export type CompiledPiCompaction = {
  readonly summary: string;
  readonly stats: CompileStats;
  readonly capped: boolean;
  readonly summaryTokens: number;
};

// Compile one Pi compaction preparation deterministically. The previous
// summary (when present) is prepended as a `compact-checkpoint` user node
// so the new summary compiles on top of the old one. Returns undefined to
// abstain when there is nothing to compile, when compilation yields zero
// entries (e.g. reasoning-only input with reasoning excluded), or when the
// framed checkpoint is not smaller than the discarded range it replaces
// (the shrink guarantee): the budget is the estimated tokens of the exact
// compile input — summarized messages plus the split-turn prefix and the
// re-entered previous summary — never the whole-context `tokensBefore`,
// which the kept tail can inflate past a growing checkpoint (H6). The hook
// falls back to shaped model compaction in all abstain cases.
export function compilePiCompaction(
  messagesToSummarize: readonly unknown[],
  previousSummary: string | undefined,
  config: CompilerConfig,
): CompiledPiCompaction | undefined {
  const live = toPiCompactionNodes(messagesToSummarize);
  const nodes: CompileNode[] =
    typeof previousSummary === "string" && previousSummary.length > 0
      ? [
          {
            seq: 1,
            message: {
              role: "user",
              content: [{ type: "text", text: previousSummary }],
              source: { kind: "compact-checkpoint" },
            },
          },
          ...live.map(node => ({ seq: node.seq + 1, message: node.message })),
        ]
      : live;
  if (nodes.length === 0) return undefined;
  const region = compileRegion(nodes, config);
  if (region.entries.length === 0) return undefined;
  const headerLine = `[vcc-compaction ${COMPILER_REV}: ${nodes.length} messages -> ${region.entries.length} entries]`;
  const footerLine = region.capped ? [`[cap enforced at ${config.maxTokens} entry tokens]`] : null;
  const summary = frameCheckpoint(region.entries, headerLine, null, footerLine, config.framing)
    .map(block => block.text)
    .join("\n\n");
  const summaryTokens = estimateEntryTokens(summary);
  if (summaryTokens >= estimatePiDiscardedTokens(nodes)) return undefined;
  return { summary, stats: region.stats, capped: region.capped, summaryTokens };
}

// Estimated tokens of the exact discarded range: the text of every compile
// node (previous-summary re-entry, summarized messages, split-turn prefix).
// Text-faithful on purpose — media blocks carry no text and count zero, so
// the estimate is a lower bound and the guard above fails safe toward
// model shaping rather than toward a growing checkpoint.
export function estimatePiDiscardedTokens(nodes: readonly CompileNode[]): number {
  let text = "";
  for (const node of nodes) {
    const content = isRecord(node.message)
      ? (node.message as { readonly content?: unknown }).content
      : undefined;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      if (!isRecord(block)) {
        continue;
      }
      if (typeof block.text === "string") {
        text += block.text;
      }
      if (block.type === "tool-call") {
        if (typeof block.name === "string") {
          text += block.name;
        }
        if (typeof block.arguments === "string") {
          text += block.arguments;
        }
      }
    }
  }
  return estimateEntryTokens(text);
}
