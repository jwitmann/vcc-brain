import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
} from "@jwitmann/vcc-brain-core/context/compiler";
import { isSafePathSegment } from "@jwitmann/vcc-brain-core/context/store";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { toPiCompilerNode } from "./compaction-compiler.ts";
import { cleanPiMessage, type PiCleanedMessage } from "./recall-snapshot.ts";

// Read-only reader for legacy checkpoint pointer mappings plus Pi's
// branch-history recall/search space builders. New compactions never write
// checkpoint maps; legacy mapping files on disk are still read.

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

// Build the ordered resolution space for recall and search. With a usable
// legacy mapping (its `firstKeptEntryId` still on the branch): mapped seqs
// read exact originals via `getEntry` (drops stay gaps, never shifted
// neighbors), then the live tail starts at `firstKeptEntryId` with dense
// continuing seqs; `prevCheckpoint` markers render stripped plain text.
// With no usable mapping — the normal post-3B case, since new compactions
// write no mappings — pure branch walk assigns dense 1-based seqs over
// current branch messages and compaction summaries: legacy tag-paired
// summaries carry `checkpoint: true`, native and `pi-tuck` summaries replay
// as plain user text (`checkpoint: false`). `(seq N)` positions come from
// `vcc-brain-search` on current branch history (branch navigation shifts
// them); checkpoint ordinals resolve straight off the branch.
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
      space.push({ seq: seqEntry.seq, cleaned, checkpoint: isCompactCheckpoint(node) });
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
    const cutIndex = branch.findIndex(
      entry => isRecord(entry) && entry.id === latestMapping.firstKeptEntryId,
    );
    for (const entry of branch.slice(cutIndex)) {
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
