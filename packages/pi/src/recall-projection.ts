import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
  projectToolResultText,
} from "@jwitmann/vcc-brain-core/context/recall";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

// Pi message-to-recall-node projection for branch-walk recall/search spaces
// (used by `checkpoint-map.ts`). The caller passes `seq`; returning null
// consumes no position in the caller's dense branch walk.

type PiRecallBlock = {
  readonly type?: string;
  readonly text?: string;
  readonly name?: string;
  readonly arguments?: unknown;
  readonly id?: string;
  readonly toolCallId?: string;
};

type PiRecallNode = {
  readonly seq: number;
  readonly message: {
    readonly role: string;
    readonly content: readonly (PiRecallBlock | null)[] | null;
    readonly toolCallId?: string;
    readonly source?: { readonly kind?: unknown } | null;
  } | null;
};

export function stringifyPiInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    const text = JSON.stringify(input);
    return typeof text === "string" ? text : String(input);
  } catch {
    return String(input);
  }
}

// Project one Pi content part to a recall block, or null to drop it. Empty
// text and missing/non-string part types drop; unknown string part types
// render as type labels rather than vanishing silently.
//
// Vocabulary-tolerant by design: serves raw AgentMessage parts (`thinking`,
// `toolCall` with `arguments`, `image`) and cleaned message parts
// (`reasoning`, `tool-call` with `input`, `media`, `tool-result` wrapper).
function toPiRecallBlock(part: unknown): PiRecallBlock | null {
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

// Project one Pi message (or cleaned message) to a recall node, or null to
// skip it. Transcript roles (`user`, `assistant`, `toolResult`) and cleaned
// `tool` messages map; system prompts, raw `compactionSummary` messages
// (`cleanPiMessage` converts them to `user` text before this call), and
// extension custom roles return null.
export function toPiRecallNode(message: unknown, seq: number): PiRecallNode | null {
  if (!isRecord(message) || typeof message.role !== "string") return null;
  const content = message.content;
  if (message.role === "user") {
    if (typeof content === "string") {
      if (content.length === 0) return null;
      return { seq, message: { role: "user", content: [{ type: "text", text: content }] } };
    }
    if (!Array.isArray(content)) return null;
    const blocks: PiRecallBlock[] = [];
    for (const part of content) {
      const block = toPiRecallBlock(part);
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    // A `<compacted-checkpoint>` summary replayed as user text counts as a
    // checkpoint node only when both tags appear (prose quoting one tag does
    // not).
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
    const blocks: PiRecallBlock[] = [];
    for (const part of content) {
      const block = toPiRecallBlock(part);
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    return { seq, message: { role: "assistant", content: blocks } };
  }
  if (message.role === "toolResult") {
    const text = typeof content === "string" ? content : projectToolResultText(content);
    if (text.length === 0) return null;
    // ToolResultMessage.toolCallId is required by the pi-ai wire type, so the
    // id-less fallback below is defensive only.
    const toolCallId = message.toolCallId;
    const blocks: PiRecallBlock[] = [{ type: "text", text }];
    if (typeof toolCallId === "string" && toolCallId !== "") {
      return { seq, message: { role: "tool", content: blocks, toolCallId } };
    }
    return { seq, message: { role: "tool", content: blocks } };
  }
  if (message.role === "tool") {
    // Cleaned tool shape: text and call id ride the `{ type: "tool-result", result }`
    // wrapper part, sharing raw `toolResult`'s text projection and seq rule.
    if (!Array.isArray(content)) return null;
    const blocks: PiRecallBlock[] = [];
    for (const part of content) {
      const block = toPiRecallBlock(part);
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

function isTaggedCheckpointBlocks(blocks: readonly PiRecallBlock[]): boolean {
  let text = "";
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text.includes(CHECKPOINT_OPEN_TAG) && text.includes(CHECKPOINT_CLOSE_TAG);
}
