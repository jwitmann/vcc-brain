import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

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
import { isSafePathSegment } from "@jwitmann/vcc-brain-core/context/store";
import { failure, isRecord, type Result, success } from "@jwitmann/vcc-brain-core/utils";

// Per-session snapshot for Pi recall/search: the lossless counterpart of
// whatever a future compaction checkpoint elides. Same envelope shape as
// packages/opencode-v2/src/compaction-snapshot.ts (`version`, `messages`,
// `count`, `lastID?`, `writtenAt`) so the two adapters converge, but the
// message cleaning is Pi-side: Pi `AgentMessage` roles (`user`,
// `assistant`, `toolResult`) and content parts (`text`, `thinking`,
// `toolCall`, image) do not match core's `RequestMessage` part model.
//
// Deliberate deviation (documented, not drift): seqs are positional
// 1-based ordinals over cleaned messages. OpenCode routes seq assignment
// through `toCompilerNode` so recall seqs match checkpoint `(seq N)`
// pointers; Pi has no checkpoints yet (compaction shaping is a later
// round), so there is nothing to align with. The shaping round must revisit
// seq assignment when checkpoints land.
export const PI_SNAPSHOT_VERSION = 1;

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

export type PiSnapshotEnvelope = {
  readonly version: number;
  readonly messages: PiCleanedMessage[];
  readonly count: number;
  readonly lastID?: string;
  readonly writtenAt: string;
};

export type PiSnapshotError = {
  readonly path: string;
  readonly cause: unknown;
};

export type PiSnapshotEvent = {
  readonly seq: number;
  readonly type: string;
  readonly data: {
    readonly message?: PiCleanedMessage;
  };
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
  return null;
}

export function buildPiSnapshot(
  messages: readonly unknown[],
): Omit<PiSnapshotEnvelope, "writtenAt"> {
  const list = Array.isArray(messages) ? messages : [];
  const cleaned: PiCleanedMessage[] = [];
  for (const message of list) {
    const kept = cleanPiMessage(message);
    if (kept !== null) cleaned.push(kept);
  }
  let lastID: string | undefined;
  for (let index = cleaned.length - 1; index >= 0; index -= 1) {
    const id = cleaned[index]?.id;
    if (typeof id === "string" && id !== "") {
      lastID = id;
      break;
    }
  }
  return {
    version: PI_SNAPSHOT_VERSION,
    messages: cleaned,
    count: cleaned.length,
    ...(lastID === undefined ? {} : { lastID }),
  };
}

export function piSnapshotNeedsWrite(
  previous:
    | { readonly version?: number; readonly count?: number; readonly lastID?: string }
    | null
    | undefined,
  next: { readonly version: number; readonly count: number; readonly lastID?: string },
): boolean {
  if (previous === null || previous === undefined) return true;
  if ((previous.version ?? PI_SNAPSHOT_VERSION) !== next.version) return true;
  if (next.count !== previous.count) return true;
  return next.lastID !== previous.lastID;
}

export type PiSnapshotSeen = {
  readonly version: number;
  readonly count: number;
  readonly lastID?: string;
};

function piSnapshotPath(root: string, sessionID: string): string {
  return join(root, `${sessionID}.json`);
}

export async function writePiSnapshot(
  root: string,
  sessionID: string,
  messages: readonly unknown[],
  at: string,
): Promise<Result<void, PiSnapshotError>> {
  const path = piSnapshotPath(root, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return failure({ path, cause: new Error("Unsafe path segment") });
  }
  const envelope: PiSnapshotEnvelope = { ...buildPiSnapshot(messages), writtenAt: at };
  try {
    await mkdir(root, { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, `${JSON.stringify(envelope)}\n`, "utf8");
    await rename(tmp, path);
  } catch (cause) {
    return failure({ path, cause });
  }
  return success(undefined);
}

export async function readPiSnapshot(
  root: string,
  sessionID: string,
): Promise<Result<PiSnapshotEnvelope | null, PiSnapshotError>> {
  const path = piSnapshotPath(root, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return failure({ path, cause: new Error("Unsafe path segment") });
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    if (isRecord(cause) && cause.code === "ENOENT") return success(null);
    return failure({ path, cause });
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return success(null);
    return success(parsed as PiSnapshotEnvelope);
  } catch (cause) {
    return failure({ path, cause });
  }
}

// Per-turn snapshot maintenance: growth-guarded, best-effort, never throws.
export async function rememberPiSnapshot(
  root: string,
  sessionID: string,
  messages: readonly unknown[],
  at: string,
  prev: PiSnapshotSeen | null | undefined,
): Promise<{ readonly wrote: boolean; readonly seen: PiSnapshotSeen | null }> {
  const kept = prev ?? null;
  try {
    const snap = buildPiSnapshot(messages);
    if (!piSnapshotNeedsWrite(kept, snap)) {
      return { wrote: false, seen: kept };
    }
    const written = await writePiSnapshot(root, sessionID, messages, at);
    if (!written.ok) {
      return { wrote: false, seen: kept };
    }
    return {
      wrote: true,
      seen: {
        version: snap.version,
        count: snap.count,
        ...(snap.lastID === undefined ? {} : { lastID: snap.lastID }),
      },
    };
  } catch {
    return { wrote: false, seen: kept };
  }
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
    if (cleaned === null || cleaned === undefined || !Array.isArray(cleaned.content)) continue;
    if (cleaned.content.length === 0) continue;
    const type =
      cleaned.role === "user"
        ? "user/message"
        : cleaned.role === "tool"
          ? "tool/result"
          : "assistant/message";
    events.push({ seq: events.length + 1, type, data: { message: cleaned } });
  }
  return events;
}

export function makePiSnapshotSession(messages: readonly PiCleanedMessage[]): {
  readonly snapshotEvents: () => readonly PiSnapshotEvent[];
  readonly eventAt: (seq: number) => PiSnapshotEvent | undefined;
  readonly events: readonly PiSnapshotEvent[];
  readonly deriveEventMessage: (event: PiSnapshotEvent) => RecallMessage | null;
} {
  const events = toPiSnapshotEvents(messages);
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

export function searchPiSnapshot(
  messages: readonly PiCleanedMessage[],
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
  const inner = makePiSnapshotSession(messages);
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

export function classifyPiSnapshotStore(
  read: Result<PiSnapshotEnvelope | null, PiSnapshotError>,
):
  | { readonly status: "failed" }
  | { readonly status: "empty" }
  | { readonly status: "ready"; readonly messages: readonly PiCleanedMessage[] } {
  if (!read.ok) return { status: "failed" };
  const messages = read.value?.messages;
  if (read.value === null || !Array.isArray(messages) || messages.length === 0) {
    return { status: "empty" };
  }
  return { status: "ready", messages };
}

export { InvalidSearchPatternError };
