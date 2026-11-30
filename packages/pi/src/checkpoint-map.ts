import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
} from "@jwitmann/vcc-brain-core/context/compiler";
import { isSafePathSegment } from "@jwitmann/vcc-brain-core/context/store";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import {
  toPiCompilerNode,
  toPiSourcedNodes,
  type PiSourcedMessage,
} from "./compaction-compiler.ts";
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

// Every landed checkpoint with its cut identity, in branch order (oldest
// first), for ordinal-addressed recall. Checkpoint texts are read straight
// off the session record, so ordinals never depend on mapping presence.
export function branchCheckpoints(branch: readonly unknown[]): {
  readonly summary: string;
  readonly firstKeptEntryId: unknown;
}[] {
  const found: { readonly summary: string; readonly firstKeptEntryId: unknown }[] = [];
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== "compaction") {
      continue;
    }
    const record = entry as { readonly summary?: unknown; readonly firstKeptEntryId?: unknown };
    if (typeof record.summary === "string" && record.summary.length > 0) {
      found.push({ summary: record.summary, firstKeptEntryId: record.firstKeptEntryId });
    }
  }
  return found;
}

export function branchCheckpointSummaries(branch: readonly unknown[]): string[] {
  return branchCheckpoints(branch).map(checkpoint => checkpoint.summary);
}

export function parseCheckpointOrdinal(id: string): number | null {
  const token = id
    .trim()
    .replace(/^\((.*)\)$/u, "$1")
    .trim();
  const ordinal = token.replace(/^checkpoint\s+/iu, "");
  const match = /^(\d+)$/u.exec(ordinal);
  if (match === null) {
    return null;
  }
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 1 ? index : null;
}

// Checkpoint-ordinal recall resolves straight off the branch: every landed
// summary stays addressable by ordinal (1 = oldest) whether or not a
// mapping owns its cut. Seq pointers inside older checkpoints name dead
// ranges; only the latest checkpoint's seqs resolve through the space.
export function recallCheckpointText(
  branch: readonly unknown[],
  id: string,
): {
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly details: null;
} {
  const ordinal = parseCheckpointOrdinal(id);
  const summaries = branchCheckpointSummaries(branch);
  if (ordinal === null) {
    return {
      content: [
        {
          type: "text",
          text: `Invalid checkpoint reference "${id}" (expected an ordinal like "1" or "checkpoint 1").`,
        },
      ],
      details: null,
    };
  }
  const summary = summaries[ordinal - 1];
  if (summary === undefined) {
    return {
      content: [
        {
          type: "text",
          text: `checkpoint ${ordinal} not found (this session has ${summaries.length} checkpoint(s))`,
        },
      ],
      details: null,
    };
  }
  return {
    content: [{ type: "text", text: `**vcc-brain-recall checkpoint ${id}**\n\n${summary}` }],
    details: null,
  };
}

// True when the branch carries a VCC-framed checkpoint with no covering
// mapping (lost/corrupt store, deleted map file). Seq pointers for such a
// cut cannot be reconstructed honestly, so seq/result/search tools must
// refuse instead of returning plausible-but-wrong content. Coverage is the
// (summary, firstKeptEntryId) pair: two cuts can share byte-identical
// summaries only with byte-identical cuts, which the host refuses to make
// twice in a row ("Already compacted"). Checkpoint ordinals stay servable:
// the texts themselves are directly readable.
export function hasUnmappedVccCheckpoint(
  branch: readonly unknown[],
  store: PiCheckpointStore | null,
): boolean {
  const covered = new Set(
    (store !== null ? store.mappings : []).map(
      mapping => `${mapping.firstKeptEntryId}\n${mapping.summary}`,
    ),
  );
  return branchCheckpoints(branch).some(
    checkpoint =>
      checkpoint.summary.includes("[vcc-compaction ")
      && !covered.has(`${String(checkpoint.firstKeptEntryId)}\n${checkpoint.summary}`),
  );
}

// One raw branch entry's candidate message for the mapping walk. Mirrors
// the host per-entry projection used by `prepareCompaction` on every known
// host shape: 0.85.1 `getMessageFromEntryForCompaction` returns
// `sessionEntryToContextMessages(entry)[0]` (compaction entries yield
// nothing), and 1.6.0 projects the same entry to the same single message
// when no context_edit applies. Message entries contribute their own
// message object (reference-identical to the preparation); everything else
// contributes nothing here. Custom-message and edited entries cannot match
// by reference and fail the walk closed (see below).
function branchMessageForMapping(entry: unknown): unknown {
  if (!isRecord(entry) || typeof entry.type !== "string") {
    return null;
  }
  if (entry.type !== "message") {
    return null;
  }
  const message = (entry as { readonly message?: unknown }).message;
  if (!isRecord(message) || typeof message.role !== "string" || message.role === "system") {
    return null;
  }
  return message;
}

// Build the seq→source mapping for one compaction from the raw branch
// entries the host summarized (`event.branchEntries`). The walk is
// deliberately projection-free: the pinned host builds the preparation
// straight from raw entries, and newer hosts derive the same range through
// a projection — aligning against the raw entries works for both, because
// message entries contribute their own message object in both shapes. For
// each entry in branch order up to (not including) the entry carrying
// `firstKeptEntryId`, the entry's candidate message is compared by
// reference against the next expected preparation message; matches consume
// one expected slot and record the entry. The split-turn prefix needs no
// special case: it sits inside that entry range by construction, and the
// expected list concatenates messages and prefix in the same order the
// override compiled. Identity contract with the host: both known
// `prepareCompaction` shapes hand the entry's own message object into the
// preparation, so reference equality is exact, not heuristic —
// custom-message and context-edited entries cannot match and fail the walk
// closed (documented limitation). A previous summary becomes the seq-1
// marker pointing at the branch entry carrying that summary text (newest
// match wins), so foreign first cuts map exactly like own ones. Returns
// null unless every expected message matches, so a stale or diverged
// branch can never install a mapping the checkpoint text disagrees with.
export function buildPiCheckpointMapping(
  branchEntries: readonly unknown[],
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
  const list = Array.isArray(branchEntries) ? branchEntries : [];
  const keptIdx = list.findIndex(
    entry => isRecord(entry) && entry.id === preparation.firstKeptEntryId,
  );
  if (keptIdx < 0) {
    return null;
  }
  const hasPrevious =
    typeof preparation.previousSummary === "string" && preparation.previousSummary.length > 0;
  let prevId: string | null = null;
  if (hasPrevious) {
    for (let index = keptIdx - 1; index >= 0; index -= 1) {
      const entry = list[index];
      if (
        isRecord(entry)
        && entry.type === "compaction"
        && entry.summary === preparation.previousSummary
        && typeof entry.id === "string"
        && entry.id !== ""
      ) {
        prevId = entry.id;
        break;
      }
    }
    if (prevId === null) {
      return null;
    }
  }
  const expected = [
    ...(Array.isArray(preparation.messagesToSummarize) ? preparation.messagesToSummarize : []),
    ...(Array.isArray(preparation.turnPrefixMessages) ? preparation.turnPrefixMessages : []),
  ];
  const sourced: PiSourcedMessage[] = [];
  // Per-entry candidate counts, keyed by entry id (not position): an
  // entry whose candidate the compiler skips contributes no nodes, so a
  // positional counter would hand the next entry's count to its neighbor
  // and every later seq would report missing instead of resolving.
  const countsByEntry = new Map<string, number>();
  let matched = 0;
  for (const entry of list.slice(0, keptIdx)) {
    if (!isRecord(entry)) {
      return null;
    }
    const candidate = branchMessageForMapping(entry);
    if (candidate === null) {
      continue;
    }
    // IDs are required only for mappable entries: unmappable entries
    // never enter the mapping either way.
    if (typeof entry.id !== "string" || entry.id === "") {
      return null;
    }
    // A matchable entry past the end of the preparation (or out of order)
    // means the branch is not the transcript the host summarized: fail
    // closed instead of installing a shifted mapping.
    if (matched >= expected.length || candidate !== expected[matched]) {
      return null;
    }
    const messageIndex = countsByEntry.get(entry.id) ?? 0;
    countsByEntry.set(entry.id, messageIndex + 1);
    sourced.push({ entryId: entry.id, messageIndex, message: candidate });
    matched += 1;
  }
  if (matched !== expected.length) {
    return null;
  }
  const shift = hasPrevious ? 1 : 0;
  const entries: PiCheckpointSeqEntry[] = toPiSourcedNodes(sourced).map(item => {
    return {
      seq: item.seq + shift,
      entryId: item.entryId ?? "",
      messageIndex: item.messageIndex,
      entryMessageCount: item.entryId !== null ? (countsByEntry.get(item.entryId) ?? 0) : 0,
      prevCheckpoint: false,
    };
  });
  if (hasPrevious && prevId !== null) {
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
// host's own `event.branchEntries` (the exact entries the host summarized,
// on every known host shape). Needs no session-manager projection call,
// which keeps the seam working on hosts that never exposed a projector.
// Returns null when the branch disagrees with the preparation; the
// override still fires, and recall degrades honestly (branch walk or the
// unmapped-cut refusal).
export async function rememberPiCheckpointMapping(
  sessionDir: string,
  sessionID: string,
  branchEntries: unknown,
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
  if (!Array.isArray(branchEntries)) {
    return null;
  }
  // Ordinal 0 is a build-only placeholder: append assigns the authoritative
  // ordinal from its own store read, serialized per session at the call site.
  const mapping = buildPiCheckpointMapping(
    branchEntries,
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
  // The authoritative ordinal is assigned inside append (serialized per
  // session); this placeholder only satisfies the mapping shape.
  const { ordinal: _ignoredOrdinal, ...rest } = mapping;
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

// Seq keep/drop and checkpoint detection run every cleaned candidate
// through the compiler: it is the single authority on which messages
// consume seqs (empty text, system roles, and unknown shapes drop out)
// and which replay as checkpoints (only user text carrying both tags;
// other roles never tag-pair, even when quoting the tags). Drops stay
// gaps (reported as missing), never shifted neighbors — there is no
// second tag-matching implementation to drift.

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
        if (cleaned === null || toPiCompilerNode(cleaned, seqEntry.seq) === null) {
          continue;
        }
        // Stripped text never tag-pairs, so markers stay plain seq events
        // by construction, never checkpoint nodes.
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
      const node = cleaned === null ? null : toPiCompilerNode(cleaned, seqEntry.seq);
      if (cleaned === null || node === null) {
        continue;
      }
      const checkpoint =
        node.message?.source !== null
        && node.message?.source !== undefined
        && typeof node.message.source.kind === "string"
        && node.message.source.kind === "compact-checkpoint";
      space.push({ seq: seqEntry.seq, cleaned, checkpoint });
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
        const node = cleaned === null ? null : toPiCompilerNode(cleaned, nextSeq);
        if (cleaned === null || node === null) {
          continue;
        }
        space.push({ seq: nextSeq, cleaned, checkpoint: isCompactCheckpoint(node) });
        nextSeq += 1;
      }
    }
    return space;
  }
  let nextSeq = 1;
  for (const entry of branch) {
    for (const raw of effectiveRawMessages(entry)) {
      const cleaned = cleanPiMessage(raw);
      const node = cleaned === null ? null : toPiCompilerNode(cleaned, nextSeq);
      if (cleaned === null || node === null) {
        continue;
      }
      space.push({ seq: nextSeq, cleaned, checkpoint: isCompactCheckpoint(node) });
      nextSeq += 1;
    }
  }
  return space;
}

function isCompactCheckpoint(node: NonNullable<ReturnType<typeof toPiCompilerNode>>): boolean {
  const source = node.message?.source;
  return (
    source !== null
    && source !== undefined
    && typeof source.kind === "string"
    && source.kind === "compact-checkpoint"
  );
}
