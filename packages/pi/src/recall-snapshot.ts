import {
  DEFAULT_MAX_RECALL_TOKENS,
  recallSession,
  resolveRecallReference,
  type RecallBlock,
  type RecallMessage,
  type RecallResult,
  type SeqSelection,
} from "@jwitmann/vcc-brain-core/context/recall";
import {
  DEFAULT_MAX_SEARCH_HITS,
  InvalidSearchPatternError,
  searchSession,
  type SearchResult,
} from "@jwitmann/vcc-brain-core/context/search";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { stringifyPiInput, toPiCompilerNode } from "./compaction-compiler.ts";
export { stringifyPiInput } from "./compaction-compiler.ts";

// Pi message cleaning and recall/search rendering for same-session
// recall. The resolution space no longer comes from a rewritten snapshot
// file (which renumbered history on every cut): `buildPiRecallSpace`
// (checkpoint-map.ts) assembles cleaned messages from the session record
// plus persisted checkpoint mappings, and the functions below resolve,
// recall, and search that space. Message cleaning is Pi-side: Pi
// `AgentMessage` roles (`user`, `assistant`, `toolResult`, plus the
// post-cut `compactionSummary`) and content parts (`text`, `thinking`,
// `toolCall`, image) do not match core's `RequestMessage` part model.
//
// Seq contract: space seqs are assigned by the same `toPiCompilerNode`
// rule as checkpoint compilation — dense 1-based, skipped messages consume
// no seq — so recall `(seq N)` selections address the same events the
// checkpoint text names. A landed checkpoint replays as a
// `compactionSummary` message kept as a checkpoint event (tag-paired),
// so checkpoint-ordinal recall keeps working after the cut.

export type PiCleanedPart = {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly result?: unknown;
  readonly mediaType?: string;
};

export type PiCleanedMessage = {
  readonly id?: string;
  readonly role: string;
  readonly content: readonly (PiCleanedPart | null)[];
};

export type PiSnapshotEvent = {
  readonly seq: number;
  readonly type: string;
  readonly data: {
    readonly message?: PiCleanedMessage;
    readonly source?: { readonly kind: string };
  };
};

function textPart(text: unknown): PiCleanedPart {
  return { type: "text", text: typeof text === "string" ? text : "" };
}

// Strip one Pi message to its storable core. Image bytes are dropped
// (recall renders media as labels); unknown future part types are kept as
// label-only parts so nothing silently vanishes.
export function cleanPiMessage(message: unknown): PiCleanedMessage | null {
  if (!isRecord(message) || typeof message.role !== "string") return null;
  const content = message.content;
  if (message.role === "user") {
    if (typeof content === "string") {
      return content.length > 0 ? { role: "user", content: [textPart(content)] } : null;
    }
    if (Array.isArray(content)) {
      const parts: PiCleanedPart[] = [];
      for (const part of content) {
        if (!isRecord(part)) continue;
        if (part.type === "text") parts.push(textPart(part.text));
        else if (part.type === "image") parts.push({ type: "media", mediaType: "image" });
        else if (typeof part.type === "string") parts.push({ type: String(part.type) });
      }
      return parts.length > 0 ? { role: "user", content: parts } : null;
    }
    return null;
  }
  if (message.role === "assistant") {
    if (!Array.isArray(content)) return null;
    const parts: PiCleanedPart[] = [];
    for (const part of content) {
      if (!isRecord(part)) continue;
      if (part.type === "text") parts.push(textPart(part.text));
      else if (part.type === "thinking") {
        parts.push({
          type: "reasoning",
          text: typeof part.thinking === "string" ? part.thinking : "",
        });
      } else if (part.type === "toolCall") {
        parts.push({
          type: "tool-call",
          id: typeof part.id === "string" ? part.id : "",
          name: typeof part.name === "string" ? part.name : "unknown",
          ...(part.arguments === undefined ? {} : { input: part.arguments }),
        });
      } else if (typeof part.type === "string") parts.push({ type: String(part.type) });
    }
    return parts.length > 0 ? { role: "assistant", content: parts } : null;
  }
  if (message.role === "toolResult") {
    const parts: PiCleanedPart[] = [];
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!isRecord(part)) continue;
        if (part.type === "text") parts.push(textPart(part.text));
        else if (part.type === "image") parts.push({ type: "media", mediaType: "image" });
        else if (typeof part.type === "string") parts.push({ type: String(part.type) });
      }
    } else if (typeof content === "string" && content.length > 0) {
      parts.push(textPart(content));
    }
    if (parts.length === 0) return null;
    const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
    return {
      ...(id !== "" ? { id } : {}),
      role: "tool",
      content: [{ type: "tool-result", id, result: parts }],
    };
  }
  // Post-cut checkpoint replay: the host projects the landed compaction as
  // a `compactionSummary` message carrying the full summary text. Kept as
  // user text (tag-paired into a checkpoint node by `toPiCompilerNode`, or
  // a plain text node for foreign summaries) so pre-cut content stays
  // recoverable after the cut instead of shifting every later seq.
  if (message.role === "compactionSummary") {
    const summary = message.summary;
    if (typeof summary !== "string" || summary.length === 0) return null;
    return { role: "user", content: [textPart(summary)] };
  }
  return null;
}

function piRecallBlock(part: PiCleanedPart): RecallBlock {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text ?? "" };
    case "reasoning":
      return { type: "reasoning", text: part.text ?? "" };
    case "tool-call":
      return {
        type: "tool-call",
        name: part.name ?? "unknown",
        arguments: stringifyPiInput(part.input),
      };
    case "tool-result": {
      const result = part.result;
      if (Array.isArray(result)) {
        const content = [];
        for (const block of result) {
          if (!isRecord(block) || typeof block.type !== "string") continue;
          if (block.type === "text") {
            content.push({
              type: "text",
              text: typeof block.text === "string" ? block.text : "",
            });
          } else content.push({ type: String(block.type) });
        }
        return { type: "tool-result", content };
      }
      return { type: "tool-result", content: [{ type: "text", text: stringifyPiInput(result) }] };
    }
    case "media":
      return { type: part.mediaType === "image" ? "image" : String(part.mediaType ?? "media") };
    default:
      return { type: String(part.type) };
  }
}

export function piSnapshotMessageToRecall(message: PiCleanedMessage): RecallMessage {
  const content = Array.isArray(message?.content) ? message.content : [];
  const blocks: RecallBlock[] = [];
  for (const part of content) {
    if (part === null || part === undefined || typeof part.type !== "string") continue;
    blocks.push(piRecallBlock(part));
  }
  return { role: message?.role ?? "user", content: blocks };
}

export function toPiSnapshotEvents(messages: readonly PiCleanedMessage[]): PiSnapshotEvent[] {
  const list = Array.isArray(messages) ? messages : [];
  const events: PiSnapshotEvent[] = [];
  for (const cleaned of list) {
    if (cleaned === null || cleaned === undefined) continue;
    // Shared seq rule with checkpoint compilation: the same
    // `toPiCompilerNode` filter assigns both, so snapshot `(seq N)` and
    // checkpoint `(seq N)` name the same message by construction.
    const node = toPiCompilerNode(cleaned, events.length + 1);
    if (node === null || node.message === null) continue;
    const role = node.message.role;
    const source =
      node.message.source !== null
      && node.message.source !== undefined
      && typeof node.message.source.kind === "string"
        ? { kind: node.message.source.kind }
        : undefined;
    const type =
      role === "user" ? "user/message" : role === "tool" ? "tool/result" : "assistant/message";
    events.push({
      seq: node.seq,
      type,
      data: {
        message: cleaned,
        ...(source === undefined ? {} : { source }),
      },
    });
  }
  return events;
}

export type PiPlacedMessage = {
  // Explicit seq: mapping seqs for summarized ranges (gaps stay gaps so
  // unresolvable pointers report missing instead of shifting), continuing
  // dense positions for the live tail and pure-walk spaces.
  readonly seq: number;
  readonly cleaned: PiCleanedMessage;
  // Checkpoint-node marker for fallback-walk compaction texts, detected
  // through the compiler's own tag rule (never set for mapping markers,
  // which render stripped by the invariant in checkpoint-map.ts).
  readonly checkpoint: boolean;
};

// Events with caller-assigned seqs for resolution spaces with honest gaps.
// Dense spaces (pure branch walks) assign the same seqs `toPiSnapshotEvents`
// would; mapped spaces keep their mapping seqs so later drops shift nothing.
export function toPlacedPiSnapshotEvents(space: readonly PiPlacedMessage[]): PiSnapshotEvent[] {
  const list = Array.isArray(space) ? space : [];
  return list.map(item => {
    const role = item.cleaned.role;
    return {
      seq: item.seq,
      type:
        role === "user" ? "user/message" : role === "tool" ? "tool/result" : "assistant/message",
      data: {
        message: item.cleaned,
        ...(item.checkpoint ? { source: { kind: "compact-checkpoint" } } : {}),
      },
    };
  });
}

export function makePiSnapshotSession(messages: readonly PiCleanedMessage[]): {
  readonly snapshotEvents: () => readonly PiSnapshotEvent[];
  readonly eventAt: (seq: number) => PiSnapshotEvent | undefined;
  readonly events: readonly PiSnapshotEvent[];
  readonly deriveEventMessage: (event: PiSnapshotEvent) => RecallMessage | null;
} {
  return makePiSnapshotSessionFromEvents(toPiSnapshotEvents(messages));
}

export function makePiSnapshotSessionFromEvents(events: readonly PiSnapshotEvent[]): {
  readonly snapshotEvents: () => readonly PiSnapshotEvent[];
  readonly eventAt: (seq: number) => PiSnapshotEvent | undefined;
  readonly events: readonly PiSnapshotEvent[];
  readonly deriveEventMessage: (event: PiSnapshotEvent) => RecallMessage | null;
} {
  const frozen = Object.freeze(events.slice());
  const bySeq = new Map(frozen.map(event => [event.seq, event]));
  return {
    snapshotEvents() {
      return frozen;
    },
    eventAt(seq: number) {
      return bySeq.get(seq);
    },
    get events() {
      return frozen;
    },
    deriveEventMessage(event: PiSnapshotEvent) {
      const cleaned = event?.data?.message;
      if (cleaned === null || cleaned === undefined) return null;
      return piSnapshotMessageToRecall(cleaned);
    },
  };
}

export function resolvePiRecallSelections(
  messages: readonly PiCleanedMessage[],
  type: string,
  id: string,
): { readonly selections: readonly SeqSelection[]; readonly errors: readonly string[] } {
  return resolveRecallReference(makePiSnapshotSession(messages), type, id);
}

export function resolvePiPlacedSelections(
  space: readonly PiPlacedMessage[],
  type: string,
  id: string,
): { readonly selections: readonly SeqSelection[]; readonly errors: readonly string[] } {
  return resolveRecallReference(
    makePiSnapshotSessionFromEvents(toPlacedPiSnapshotEvents(space)),
    type,
    id,
  );
}

export function recallFromPiSnapshot(
  messages: readonly PiCleanedMessage[],
  selections: readonly SeqSelection[],
  maxRecallTokens: number = DEFAULT_MAX_RECALL_TOKENS,
): RecallResult {
  const budget =
    typeof maxRecallTokens === "number" && Number.isFinite(maxRecallTokens) && maxRecallTokens > 0
      ? maxRecallTokens
      : DEFAULT_MAX_RECALL_TOKENS;
  return recallSession(makePiSnapshotSession(messages), selections, { maxRecallTokens: budget });
}

export function recallFromPlacedPiSnapshot(
  space: readonly PiPlacedMessage[],
  selections: readonly SeqSelection[],
  maxRecallTokens: number = DEFAULT_MAX_RECALL_TOKENS,
): RecallResult {
  const budget =
    typeof maxRecallTokens === "number" && Number.isFinite(maxRecallTokens) && maxRecallTokens > 0
      ? maxRecallTokens
      : DEFAULT_MAX_RECALL_TOKENS;
  return recallSession(
    makePiSnapshotSessionFromEvents(toPlacedPiSnapshotEvents(space)),
    selections,
    {
      maxRecallTokens: budget,
    },
  );
}

export function searchPiSnapshot(
  messages: readonly PiCleanedMessage[],
  patternSource: string,
  config: { readonly maxSearchHits?: number; readonly maxRecallTokens?: number } = {},
): SearchResult {
  return searchPiSnapshotEvents(toPiSnapshotEvents(messages), patternSource, config);
}

export function searchPlacedPiSnapshot(
  space: readonly PiPlacedMessage[],
  patternSource: string,
  config: { readonly maxSearchHits?: number; readonly maxRecallTokens?: number } = {},
): SearchResult {
  return searchPiSnapshotEvents(toPlacedPiSnapshotEvents(space), patternSource, config);
}

function searchPiSnapshotEvents(
  events: readonly PiSnapshotEvent[],
  patternSource: string,
  config: { readonly maxSearchHits?: number; readonly maxRecallTokens?: number } = {},
): SearchResult {
  const input = config !== null && typeof config === "object" ? config : {};
  const maxSearchHits =
    typeof input.maxSearchHits === "number"
    && Number.isFinite(input.maxSearchHits)
    && input.maxSearchHits > 0
      ? Math.floor(input.maxSearchHits)
      : DEFAULT_MAX_SEARCH_HITS;
  const maxRecallTokens =
    typeof input.maxRecallTokens === "number"
    && Number.isFinite(input.maxRecallTokens)
    && input.maxRecallTokens > 0
      ? input.maxRecallTokens
      : DEFAULT_MAX_RECALL_TOKENS;
  const inner = makePiSnapshotSessionFromEvents(events);
  const live = inner.snapshotEvents();
  const padded: readonly PiSnapshotEvent[] = [
    { seq: 0, type: "session.created", data: {} },
    ...live,
  ];
  const paddedSession = {
    snapshotEvents() {
      return padded;
    },
    eventAt(seq: number) {
      if (seq === 0) return padded[0];
      return inner.eventAt(seq);
    },
    get events() {
      return padded;
    },
    deriveEventMessage(event: PiSnapshotEvent) {
      if (event?.seq === 0) return null;
      return inner.deriveEventMessage(event);
    },
  };
  const out = searchSession(paddedSession, patternSource, { maxSearchHits, maxRecallTokens });
  const hits = out.hits.filter(hit => hit.seq !== 0);
  const dropped = out.hits.length - hits.length;
  const totalMatches = out.totalMatches - dropped;
  const omitted = Math.max(0, totalMatches - hits.length);
  const lines = [
    `[search "${out.pattern}": ${totalMatches} matching event(s)]`,
    ...hits.map(hit => hit.text),
    ...(omitted > 0
      ? [`[${omitted} more matching event(s) omitted — narrow the pattern or use recall]`]
      : []),
    ...(out.truncated ? ["[search budget exhausted; some hits were cut]"] : []),
  ];
  if (hits.length > 0)
    lines.push("[use recall with a (seq N) pointer to restore any hit's full original content]");
  return { ...out, totalMatches, hits, omitted, text: lines.join("\n\n") };
}

export function formatPiRecallReply(type: string, id: string, recalled: RecallResult): string {
  const label =
    `**vcc-brain-recall ${type} ${id}** (${recalled.seqs.length} event(s), ${recalled.tokens} tokens`
    + `${recalled.missing > 0 ? `, ${recalled.missing} missing` : ""}`
    + `${recalled.truncated ? ", budget-truncated" : ""})`;
  return `${label}\n\n${recalled.text}`;
}

export function formatPiSearchReply(pattern: string, found: SearchResult): string {
  return `**vcc-brain-search ${pattern}** (${found.totalMatches} matching event(s))\n\n${found.text}`;
}

export { InvalidSearchPatternError };
