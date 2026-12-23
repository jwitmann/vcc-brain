import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
  type CompileContentBlock,
  type CompileNode,
  projectToolResultText,
} from "@jwitmann/vcc-brain-core/context/compiler";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

// Pi message-to-compiler-node projection helpers shared by branch-walk
// recall/search space builders (recall-snapshot.ts and checkpoint-map.ts);
// sourced/batch wrappers retained for projection parity tests. Local
// verbatim checkpoint compilation is removed.

export function stringifyPiInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    const text = JSON.stringify(input);
    return typeof text === "string" ? text : String(input);
  } catch {
    return String(input);
  }
}

// Project one Pi content part to a compiler block, or null to drop it.
// Empty text and unknown/missing part types drop the part rather than
// emitting an empty or invented block type.
//
// Vocabulary-tolerant by design: the same function serves raw AgentMessage
// parts (`thinking`, `toolCall` with `arguments`, `image`, raw tool-result
// content) and cleaned snapshot parts (`reasoning`, `tool-call` with
// `input`, `media`, the `{ type: "tool-result", result }` wrapper). Both
// spellings project identically under one projection rule.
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

// Map one Pi message (or cleaned snapshot message) to a compiler node, or
// null to skip it. Transcript roles (`user`, `assistant`, `toolResult`) and
// cleaned snapshot `tool` messages map; system prompts, raw
// `compactionSummary` messages (cleanPiMessage converts them to `user` text
// before this call), and extension custom roles return null.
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

// A message with its source provenance and dense 1-based seq. `seq` is
// assigned in `toPiSourcedNodes` alone so sourced and batch projections
// assign identical positions and skipped messages consume none.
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

// Project a message batch into compiler nodes with dense 1-based seqs (first
// projected message = seq 1; skipped messages consume none). Retained for
// projection parity tests; branch-walk recall passes seqs to toPiCompilerNode.
export function toPiCompactionNodes(messages: readonly unknown[]): CompileNode[] {
  const list = Array.isArray(messages) ? messages : [];
  return toPiSourcedNodes(
    list.map((message, messageIndex) => ({ entryId: null, messageIndex, message })),
  ).map(item => item.node);
}
