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
  type CompileContentBlock,
  type CompileNode,
  type CompilerConfig,
  type CompileStats,
} from "@jwitmann/vcc-brain-core/context/compiler";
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
// agent-callable recovery surface on this host.
export function resolvePiCompilerConfig(): CompilerConfig {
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
      recallGuide:
        'RECALL: append-only log — nothing is lost. `vcc-brain-recall` restores original content: type "seq", id "3-7"; "result", id "3"; "checkpoint", id "1" (`[checkpoint N]` = dropped). `vcc-brain-search` finds by keyword.',
    },
    checkpointOrdinals: null,
    debug: false,
    debugSink: null,
  };
}

// Stringify one tool-call's arguments for a one-liner: strings pass
// through, everything else JSON-encodes, unserializable values collapse.
function stringifyPiToolInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    const text = JSON.stringify(input);
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

// Classify an image part for a media label (bytes are never stored or
// compiled). Unknown future part types fall through to label-only blocks.
function piMediaLabel(): string {
  return "image";
}

// Project one Pi content part to a compiler block, or null to drop it.
function toPiBlock(part: unknown): CompileContentBlock | null {
  if (!isRecord(part)) return null;
  switch (part.type) {
    case "text": {
      const text = part.text;
      return { type: "text", text: typeof text === "string" ? text : "" };
    }
    case "thinking": {
      const thinking = part.thinking;
      return { type: "reasoning", text: typeof thinking === "string" ? thinking : "" };
    }
    case "toolCall": {
      const id = part.id;
      const name = part.name;
      return {
        type: "tool-call",
        id: typeof id === "string" ? id : "",
        name: typeof name === "string" ? name : "unknown",
        arguments: stringifyPiToolInput(part.arguments),
      };
    }
    case "image":
      return { type: piMediaLabel() };
    default:
      return { type: String(part.type) };
  }
}

// Join the text of tool-result content parts for a text block.
function projectPiResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      texts.push(part.text);
    } else if (part.type === "image") {
      texts.push(`[${piMediaLabel()}]`);
    } else if (typeof part.type === "string") {
      texts.push(`[${part.type}]`);
    }
  }
  return texts.join("\n");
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
    const text = projectPiResultContent(content);
    if (text.length === 0) return null;
    const toolCallId = message.toolCallId;
    const blocks: CompileContentBlock[] = [{ type: "text", text }];
    if (typeof toolCallId === "string" && toolCallId !== "") {
      return { seq, message: { role: "tool", content: blocks, toolCallId } };
    }
    return { seq, message: { role: "tool", content: blocks } };
  }
  return null;
}

// Project the summarized messages into compiler nodes, assigning durable
// seqs (first summarized message = seq 1). Skipped messages consume no seq.
export function toPiCompactionNodes(messages: readonly unknown[]): CompileNode[] {
  const list = Array.isArray(messages) ? messages : [];
  const nodes: CompileNode[] = [];
  for (const message of list) {
    const node = toPiCompilerNode(message, nodes.length + 1);
    if (node !== null) nodes.push(node);
  }
  return nodes;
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
// abstain when there is nothing to compile, or when the framed checkpoint
// is not smaller than the request it replaces (the shrink guarantee) —
// the hook falls back to shaped model compaction in both cases.
export function compilePiCompaction(
  messagesToSummarize: readonly unknown[],
  previousSummary: string | undefined,
  config: CompilerConfig,
  requestTokens: number,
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
  const headerLine = `[vcc-compaction ${COMPILER_REV}: ${nodes.length} messages -> ${region.entries.length} entries]`;
  const footerLine = region.capped ? [`[cap enforced at ${config.maxTokens} entry tokens]`] : null;
  const summary = frameCheckpoint(region.entries, headerLine, null, footerLine, config.framing)
    .map(block => block.text)
    .join("\n\n");
  const summaryTokens = estimateEntryTokens(summary);
  if (summaryTokens >= requestTokens) return undefined;
  return { summary, stats: region.stats, capped: region.capped, summaryTokens };
}
