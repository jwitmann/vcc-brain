import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
} from "@jwitmann/vcc-brain-core/context/compiler";
import { isSafePathSegment } from "@jwitmann/vcc-brain-core/context/store";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { toPiSourcedNodes, type PiSourcedMessage } from "./compaction-compiler.ts";
import { cleanPiMessage, type PiCleanedMessage } from "./recall-snapshot.ts";

// Checkpoint-pointer mapping: the seq-stable counterpart of snapshot
// rewriting. Pi's append-only session entries are the canonical original
// content (DSH durable-log parity); the adapter persists only the
// checkpoint `(seq N)` → source-event mapping, computed at compaction time
// by walking the exact projection the host summarized. Post-cut recall
// resolves pointers through `sessionManager.getEntry` (branch-independent,
// restart-safe) instead of a rewritten snapshot that renumbers history.
//
// Seq contract: mapping seqs are assigned by the shared `toPiSourcedNodes`
// rule, so they agree with the framed checkpoint's `(seq N)` pointers by
// construction — including the previous-summary shift (seq 1 names the
// previous checkpoint) and split-turn prefixes (covered by the entry range
// regardless of where the message boundary falls).
//
// Two treatments of checkpoint text, one invariant each (do not merge):
// - The seq-1 previous-summary marker renders as STRIPPED plain user text
//   so it never becomes a checkpoint node: it must not consume a
//   checkpoint ordinal, or every later ordinal would shift by one.
// - Fallback-walk (and tail) compaction summaries keep their tags and DO
//   replay as checkpoint nodes, preserving `recall checkpoint N` where no
//   mapping owns the cut (pre-cut, shaped, foreign).

export const PI_CHECKPOINT_MAP_VERSION = 1;

export type PiCheckpointSeqEntry = {
  // Dense seq in the checkpoint's pointer space.
  readonly seq: number;
  // Source session entry. Previous-summary markers point at the previous
  // compaction entry (resolved through its summary text, never through
  // checkpoint ordinals, so foreign first cuts map exactly like own ones).
  readonly entryId: string;
  // Index within the entry's system-filtered messages. Message entries
  // always fan out to exactly one message on this host; a stored count
  // mismatch at resolve time means the entry drifted and the seq reports
  // missing instead of a neighbor's content.
  readonly messageIndex: number;
  // Filtered message count of the source entry at map time (see above).
  readonly entryMessageCount: number;
  // True only for previous-summary markers, which render the referenced
  // compaction summary as stripped plain text (never a checkpoint node).
  readonly prevCheckpoint: boolean;
};

export type PiCheckpointMapping = {
  readonly ordinal: number;
  readonly createdAt: string;
  readonly firstKeptEntryId: string;
  readonly summary: string;
  readonly entries: readonly PiCheckpointSeqEntry[];
};

export type PiCheckpointStore = {
  readonly version: number;
  readonly mappings: readonly PiCheckpointMapping[];
};

function checkpointMapPath(sessionDir: string, sessionID: string): string {
  return join(sessionDir, "vcc-brain", "checkpoint-maps", `${sessionID}.json`);
}

function isPiCheckpointStore(value: unknown): value is PiCheckpointStore {
  return (
    isRecord(value)
    && (value.version ?? PI_CHECKPOINT_MAP_VERSION) === PI_CHECKPOINT_MAP_VERSION
    && Array.isArray(value.mappings)
  );
}

export async function readPiCheckpointStore(
  sessionDir: string,
  sessionID: string,
): Promise<PiCheckpointStore | null> {
  const path = checkpointMapPath(sessionDir, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return null;
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPiCheckpointStore(parsed)) {
      return null;
    }
    return { version: PI_CHECKPOINT_MAP_VERSION, mappings: parsed.mappings };
  } catch {
    return null;
  }
}

async function writePiCheckpointStore(
  sessionDir: string,
  sessionID: string,
  store: PiCheckpointStore,
): Promise<boolean> {
  const path = checkpointMapPath(sessionDir, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return false;
  }
  try {
    await mkdir(join(sessionDir, "vcc-brain", "checkpoint-maps"), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, `${JSON.stringify(store)}\n`, "utf8");
    await rename(tmp, path);
    return true;
  } catch {
    return false;
  }
}

// Append one mapping, assigning its ordinal authoritatively from the store
// read inside this call. Callers serialize appends per session (the
// compaction seam uses `runPiSessionSerialized`) so two writers can never
// read the same length and assign the same ordinal. Best-effort: null when
// the store cannot be persisted; recall then falls back to the branch walk
// or the unmapped-cut refusal.
export async function appendPiCheckpointMapping(
  sessionDir: string,
  sessionID: string,
  mapping: Omit<PiCheckpointMapping, "ordinal">,
): Promise<PiCheckpointMapping | null> {
  const existing = await readPiCheckpointStore(sessionDir, sessionID);
  const next: PiCheckpointMapping = {
    ...mapping,
    ordinal: (existing?.mappings.length ?? 0) + 1,
  };
  const store: PiCheckpointStore = {
    version: PI_CHECKPOINT_MAP_VERSION,
    mappings: [...(existing?.mappings ?? []), next],
  };
  const written = await writePiCheckpointStore(sessionDir, sessionID, store);
  return written ? next : null;
}

// Every landed checkpoint summary in branch order (oldest first) for
// ordinal-addressed recall. Checkpoint texts are read straight off the
// session record, so ordinals never depend on mapping presence.
export function branchCheckpointSummaries(branch: readonly unknown[]): string[] {
  const summaries: string[] = [];
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== "compaction") {
      continue;
    }
    const summary = (entry as { readonly summary?: unknown }).summary;
    if (typeof summary === "string" && summary.length > 0) {
      summaries.push(summary);
    }
  }
  return summaries;
}

// True when the branch carries a VCC-framed checkpoint no stored mapping
// covers (lost/corrupt store, deleted map file). Seq pointers for such a
// cut cannot be reconstructed honestly, so seq/result/search tools must
// refuse instead of returning plausible-but-wrong content. Checkpoint
// ordinals stay servable: the texts themselves are directly readable.
export function hasUnmappedVccCheckpoint(
  branch: readonly unknown[],
  store: PiCheckpointStore | null,
): boolean {
  const covered = new Set((store !== null ? store.mappings : []).map(mapping => mapping.summary));
  return branchCheckpointSummaries(branch).some(
    summary => summary.includes("[vcc-compaction ") && !covered.has(summary),
  );
}

export type PiProjectedEntry = {
  readonly sourceEntry: { readonly id?: unknown; readonly type?: unknown };
  readonly messages: readonly unknown[];
};

function isSystemMessage(message: unknown): boolean {
  return isRecord(message) && message.role === "system";
}

// Build the seq→source mapping for one compaction from the live session
// projection. Mirrors the host `prepareCompaction` range exactly: entries
// from after the newest landed checkpoint (the projection lists newest
// first, so the first match is the newest) up to (not including) the entry
// carrying `firstKeptEntryId`. The split-turn prefix needs no special case:
// it sits inside that entry range by construction, and the expected list
// concatenates messages and prefix in the same order the override
// compiled. Returns null unless the walked messages match the preparation
// message-for-message (same count, same references), so a stale or
// diverged projection can never install a mapping the checkpoint text
// disagrees with.
export function buildPiCheckpointMapping(
  projectedEntries: readonly PiProjectedEntry[],
  preparation: {
    readonly firstKeptEntryId: string;
    readonly messagesToSummarize: readonly unknown[];
    readonly turnPrefixMessages: readonly unknown[];
    readonly previousSummary: unknown;
  },
  ordinal: number,
  summary: string,
  at: string,
): PiCheckpointMapping | null {
  if (!Array.isArray(projectedEntries)) {
    return null;
  }
  const list: readonly PiProjectedEntry[] = projectedEntries;
  // Newest-first projection order, so the first landed checkpoint is the
  // newest: older compactions already sit inside the retained range, but
  // their projected contribution is empty and they contribute no messages.
  const prevIdx = list.findIndex(
    entry =>
      entry?.sourceEntry?.type === "compaction"
      && Array.isArray(entry.messages)
      && entry.messages.length > 0,
  );
  const boundaryStart = prevIdx >= 0 ? prevIdx + 1 : 0;
  const hasPrevious =
    typeof preparation.previousSummary === "string" && preparation.previousSummary.length > 0;
  if (hasPrevious !== prevIdx >= 0) {
    return null;
  }
  const keptIdx = list.findIndex(entry => entry?.sourceEntry?.id === preparation.firstKeptEntryId);
  if (keptIdx < boundaryStart) {
    return null;
  }
  const sourced: PiSourcedMessage[] = [];
  const counts: number[] = [];
  for (const entry of list.slice(boundaryStart, keptIdx)) {
    const id = entry?.sourceEntry?.id;
    if (typeof id !== "string" || id === "") {
      return null;
    }
    const messages = Array.isArray(entry.messages)
      ? entry.messages.filter(message => !isSystemMessage(message))
      : [];
    counts.push(messages.length);
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      sourced.push({ entryId: id, messageIndex, message: messages[messageIndex] });
    }
  }
  const expected = [
    ...(Array.isArray(preparation.messagesToSummarize) ? preparation.messagesToSummarize : []),
    ...(Array.isArray(preparation.turnPrefixMessages) ? preparation.turnPrefixMessages : []),
  ];
  if (sourced.length !== expected.length) {
    return null;
  }
  for (let index = 0; index < sourced.length; index += 1) {
    if (sourced[index]?.message !== expected[index]) {
      return null;
    }
  }
  const shift = hasPrevious ? 1 : 0;
  // counts[] is per entry while nodes are per message: advance only when
  // the node crosses into a new entry's messages.
  let atEntry = -1;
  let lastEntryId: string | null = null;
  const entries: PiCheckpointSeqEntry[] = toPiSourcedNodes(sourced).map(item => {
    if (item.entryId !== lastEntryId) {
      atEntry += 1;
      lastEntryId = item.entryId;
    }
    return {
      seq: item.seq + shift,
      entryId: item.entryId ?? "",
      messageIndex: item.messageIndex,
      entryMessageCount: counts[atEntry] ?? 0,
      prevCheckpoint: false,
    };
  });
  if (hasPrevious) {
    const prevId = list[prevIdx]?.sourceEntry?.id;
    if (typeof prevId !== "string" || prevId === "") {
      return null;
    }
    entries.unshift({
      seq: 1,
      entryId: prevId,
      messageIndex: 0,
      entryMessageCount: 1,
      prevCheckpoint: true,
    });
  }
  return {
    ordinal,
    createdAt: at,
    firstKeptEntryId: preparation.firstKeptEntryId,
    summary,
    entries,
  };
}

// Build and persist the mapping for one fired verbatim override from the
// live session projection. The projection must come from the current branch
// (the same branch the host summarized): `event.branchEntries` are raw
// entries without the host-applied projection (`sourceEntry.id`, edits),
// which only the session manager's projector produces. Returns null when
// the projection is unavailable or disagrees with the preparation; the
// override still fires, and recall degrades honestly (branch walk or the
// unmapped-cut refusal).
export async function rememberPiCheckpointMapping(
  sessionDir: string,
  sessionID: string,
  sessionManager: unknown,
  preparation: {
    readonly firstKeptEntryId?: unknown;
    readonly messagesToSummarize?: unknown;
    readonly turnPrefixMessages?: unknown;
    readonly previousSummary?: unknown;
  },
  summary: string,
): Promise<PiCheckpointMapping | null> {
  if (typeof preparation.firstKeptEntryId !== "string" || preparation.firstKeptEntryId === "") {
    return null;
  }
  let projected: readonly PiProjectedEntry[] | null = null;
  try {
    const manager = sessionManager as {
      buildSessionProjection?: () => { readonly entries?: unknown };
    };
    const projection = manager.buildSessionProjection?.();
    if (projection !== undefined && projection !== null && Array.isArray(projection.entries)) {
      projected = projection.entries as readonly PiProjectedEntry[];
    }
  } catch {
    projected = null;
  }
  if (projected === null) {
    return null;
  }
  // Ordinal 0 is a build-only placeholder: append assigns the authoritative
  // ordinal from its own store read, serialized per session at the call site.
  const mapping = buildPiCheckpointMapping(
    projected,
    {
      firstKeptEntryId: preparation.firstKeptEntryId,
      messagesToSummarize: Array.isArray(preparation.messagesToSummarize)
        ? preparation.messagesToSummarize
        : [],
      turnPrefixMessages: Array.isArray(preparation.turnPrefixMessages)
        ? preparation.turnPrefixMessages
        : [],
      previousSummary: preparation.previousSummary,
    },
    0,
    summary,
    new Date().toISOString(),
  );
  if (mapping === null) {
    return null;
  }
  const { ordinal: _placeholder, ...rest } = mapping;
  return appendPiCheckpointMapping(sessionDir, sessionID, rest);
}

function stripCheckpointTags(summary: string): string {
  return summary.split(CHECKPOINT_OPEN_TAG).join("").split(CHECKPOINT_CLOSE_TAG).join("");
}

// Effective model-visible messages of one raw branch entry. Message entries
// contribute their message; compaction entries contribute their summary as
// `compactionSummary`; everything else contributes nothing — mirroring the
// compiler filter, which skips those roles. Context edits are not applied
// here (documented limitation, same as the snapshot model it replaces):
// recall renders the entry as stored.
function effectiveRawMessages(entry: unknown): unknown[] {
  if (!isRecord(entry) || typeof entry.type !== "string") {
    return [];
  }
  if (entry.type === "message") {
    const message = (entry as { readonly message?: unknown }).message;
    if (!isRecord(message) || typeof message.role !== "string" || message.role === "system") {
      return [];
    }
    return [message];
  }
  if (entry.type === "compaction") {
    const summary = (entry as { readonly summary?: unknown }).summary;
    return typeof summary === "string" && summary.length > 0
      ? [{ role: "compactionSummary", summary }]
      : [];
  }
  return [];
}

export type PiRecallSessionManager = {
  getBranch(): unknown[];
  getEntry(id: string): unknown;
};

export type PiPlacedMessage = {
  // Explicit seq: mapping seqs for summarized ranges (gaps stay gaps so
  // unresolvable pointers report missing instead of shifting), continuing
  // dense positions for the live tail and pure-walk spaces.
  readonly seq: number;
  readonly cleaned: PiCleanedMessage;
  // Checkpoint-node marker for fallback-walk compaction texts, detected
  // through the compiler's own tag rule (never set for mapping markers,
  // which render stripped by the invariant above).
  readonly checkpoint: boolean;
};

function isTaggedCheckpointText(cleaned: PiCleanedMessage): boolean {
  // Mirrors the compiler's tag-pairing rule (user text carrying both
  // checkpoint tags replays as a compact-checkpoint node); other roles
  // never tag-pair, even when quoting the tags.
  if (cleaned.role !== "user") {
    return false;
  }
  for (const part of cleaned.content) {
    if (part === null || part === undefined || part.type !== "text") {
      continue;
    }
    const text = (part as { readonly text?: unknown }).text;
    if (
      typeof text === "string"
      && text.includes(CHECKPOINT_OPEN_TAG)
      && text.includes(CHECKPOINT_CLOSE_TAG)
    ) {
      return true;
    }
  }
  return false;
}

// Build the ordered resolution space for recall and search: mapped seqs
// (exact originals via `getEntry`), then the live tail after the mapped
// cut, then nothing else — checkpoint texts are ordinal-addressed straight
// off the branch and never enter the seq space, so no text is addressable
// twice. With no usable mapping (pre-cut, shaped/foreign cuts, missing
// store, or a branch that no longer contains the mapped cut) the space
// degrades to a pure branch walk: compaction texts replay as checkpoint
// nodes exactly as the first checkpoint will name them.
export function buildPiRecallSpace(
  manager: PiRecallSessionManager,
  store: PiCheckpointStore | null,
): PiPlacedMessage[] {
  let branch: unknown[];
  try {
    branch = manager.getBranch();
  } catch {
    return [];
  }
  if (!Array.isArray(branch)) {
    return [];
  }
  const latest =
    store !== null && store.mappings.length > 0
      ? store.mappings[store.mappings.length - 1]
      : undefined;
  const latestMapping =
    latest !== undefined
    && branch.some(entry => isRecord(entry) && entry.id === latest.firstKeptEntryId)
      ? latest
      : null;
  const space: PiPlacedMessage[] = [];
  if (latestMapping !== null) {
    for (const seqEntry of latestMapping.entries) {
      let raw: unknown;
      try {
        raw = manager.getEntry(seqEntry.entryId);
      } catch {
        continue;
      }
      if (!isRecord(raw)) {
        continue;
      }
      if (raw.type === "compaction") {
        // Previous-summary marker (the only compaction entry a mapping can
        // name): render its summary stripped, as a plain seq event.
        if (!seqEntry.prevCheckpoint) {
          continue;
        }
        const summary = typeof raw.summary === "string" ? raw.summary : "";
        if (summary === "") {
          continue;
        }
        const cleaned = cleanPiMessage({ role: "user", content: stripCheckpointTags(summary) });
        if (cleaned === null) {
          continue;
        }
        space.push({ seq: seqEntry.seq, cleaned, checkpoint: false });
        continue;
      }
      const candidates = effectiveRawMessages(raw);
      if (candidates.length !== seqEntry.entryMessageCount) {
        continue;
      }
      const cleaned =
        seqEntry.messageIndex >= 0 && seqEntry.messageIndex < candidates.length
          ? cleanPiMessage(candidates[seqEntry.messageIndex])
          : null;
      if (cleaned === null) {
        continue;
      }
      space.push({ seq: seqEntry.seq, cleaned, checkpoint: false });
    }
    // Tail seqs continue after the mapping's highest seq, whatever the
    // resolve rate above: dropped entries leave honest gaps (reported as
    // missing), never shifted neighbors.
    let nextSeq =
      latestMapping.entries.length > 0
        ? Math.max(...latestMapping.entries.map(item => item.seq)) + 1
        : 1;
    // The tail starts AT the mapped cut: firstKeptEntryId names the
    // first kept message, not the compaction entry.
    const cutIdx = branch.findIndex(
      entry => isRecord(entry) && entry.id === latestMapping.firstKeptEntryId,
    );
    for (const entry of branch.slice(cutIdx)) {
      for (const raw of effectiveRawMessages(entry)) {
        const cleaned = cleanPiMessage(raw);
        if (cleaned === null) {
          continue;
        }
        space.push({ seq: nextSeq, cleaned, checkpoint: isTaggedCheckpointText(cleaned) });
        nextSeq += 1;
      }
    }
    return space;
  }
  let nextSeq = 1;
  for (const entry of branch) {
    for (const raw of effectiveRawMessages(entry)) {
      const cleaned = cleanPiMessage(raw);
      if (cleaned === null) {
        continue;
      }
      space.push({ seq: nextSeq, cleaned, checkpoint: isTaggedCheckpointText(cleaned) });
      nextSeq += 1;
    }
  }
  return space;
}
