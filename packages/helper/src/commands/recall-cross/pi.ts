import { createHash } from "node:crypto";

import { RECALL_CROSS_EXCERPT_HEADER } from "@jwitmann/vcc-brain-core/recall-cross/ranking";
import type { SessionRecord } from "@jwitmann/vcc-brain-core/recall-cross/types";
import { Data, Effect, FileSystem, Option } from "effect";

import { listFiles } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import { normalizeProject, RECALL_TOOL_NAMES } from "./dsh.ts";
import type { RecallIndexPaths } from "./index.ts";
import {
  coerceNumber,
  ensureFileStatColumns,
  ensureRecallIndexPaths,
  fingerprintBytes,
  insertTurns,
  openDatabase,
  purgeForgottenTurns,
  RECALL_RETENTION_MS,
  readForgottenIds,
  readStoredFileStat,
  recordFileFingerprint,
} from "./store.ts";

// Pi session ingest. Reads `*.jsonl` session files under a sessions root
// (`~/.pi/agent/sessions/<slug>/*.jsonl`), one JSON object per line, and
// converges user/assistant text plus tool-result text to the shared
// `SessionRecord` shape. Runs only in the helper CLI process (node);
// adapters never import this module.
//
// Shape notes (verified against live sessions 2026-11-29): a `session`
// header line (`{type, version: 3, id, timestamp, cwd}`), then `message`
// entries (`{type, id, timestamp, message: {role, content, ...}}`) with
// roles `system` (string content, skipped), `user` (content list of text
// parts), `assistant` (content list of text/thinking/toolCall parts), and
// `toolResult` (`toolCallId`, `isError`, content list). Non-message entries
// (`model_change`, `context_edit`, `custom`, …) never enter the index.
// Pi entries carry hex ids, not numeric seqs, so the index seq is the
// 1-based ordinal over kept message entries and the pointer names the file
// plus that ordinal.

// Sessions root inside the effective agent directory. `--agent-dir` /
// PI_CODING_AGENT_DIR moves it; the helper inherits the variable from
// the environment (the host sets it before extensions and child
// processes load). Tilde expands against home; anything else is used
// verbatim so absolute and container-relative overrides both work.
export function defaultPiSessionsRoot(home: string): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  if (typeof override === "string" && override !== "") {
    const base = override.startsWith("~/") ? `${home}/${override.slice(2)}` : override;
    return `${base}/sessions`;
  }
  return `${home}/.pi/agent/sessions`;
}

// Source key for one Pi session file, derived from the path alone so the
// sync can query stored state before parsing the session header (P1). The
// `pi:` prefix keeps the DSH orphan sweep (path-based) from touching these
// rows. The middle segment is the basename plus a short hash of the full
// path: two files in different directories sharing a basename never share
// a key. The session id is deliberately NOT part of the key: one file
// holds one session, and a changed header changes the content hash, which
// already forces delete-then-insert. Rows indexed under the previous
// `pi:<base>:<digest>:<sessionId>` shape are never marked seen, so the
// orphan sweep below deletes them once and the file reindexes cleanly.
export function piFileKey(filePath: string): string {
  const base =
    filePath
      .split("/")
      .filter(part => part !== "")
      .pop() ?? "session.jsonl";
  const digest = createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  return `pi:${base}:${digest}`;
}

export class PiSessionError extends Data.TaggedError("PiSessionError")<{
  readonly file: string;
  readonly reason: "no-header" | "unsupported-version" | "undecodable";
}> {}

export type PiFileIngest = {
  readonly sessionId: string;
  readonly records: readonly SessionRecord[];
  readonly turnsSkipped: number;
  readonly corruptLines: number;
  readonly partial: boolean;
};

export type PiFileSkip = {
  readonly file: string;
  readonly reason: string;
};

export type PiIngestSummary = {
  readonly records: readonly SessionRecord[];
  readonly filesRead: number;
  readonly filesSkipped: readonly PiFileSkip[];
  readonly turnsSkipped: number;
  readonly corruptLines: number;
};

// Tool-call input is unbounded provider JSON; the index keeps the tool name
// only (no arguments at all) so one giant tool call cannot bloat the index.
type CandidateTurn = {
  readonly seq: number;
  readonly time: number;
  readonly kind: "user" | "assistant" | "tool" | "checkpoint";
  readonly text: string;
  readonly resultCallId: string | null;
};

// Join the `{type: "text", text}` items of a message content value. A bare
// string (system prompts) passes through; non-text items (thinking, tool
// calls, media) never enter the index.
function joinTextItems(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function readTime(value: unknown): number {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return coerceNumber(value);
}

// Ingest one Pi session file from its raw bytes. Split from the file read
// so the sync can hash the same buffer it parses: one read feeds both
// change detection and ingestion (H5). Corrupt JSONL lines skip with a
// count; a missing header or wrong format version fails the file while the
// walk continues. Every indexed session is whole by construction.
export const ingestPiBytes = Effect.fn("ingestPiBytes")(function* (
  raw: Uint8Array,
  file: string,
  slug: string,
) {
  let text: string;
  try {
    text = Buffer.from(raw).toString("utf8");
  } catch {
    return yield* new PiSessionError({ file, reason: "undecodable" });
  }

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let sessionTime = 0;
  let corruptLines = 0;
  let ordinal = 0;
  const candidates: CandidateTurn[] = [];
  const recallCallIds = new Set<string>();

  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      corruptLines += 1;
      continue;
    }
    if (!isRecord(event)) {
      corruptLines += 1;
      continue;
    }
    const type = readString(event, "type");

    if (type === "session") {
      if (coerceNumber(event.version) !== 3) {
        return yield* new PiSessionError({ file, reason: "unsupported-version" });
      }
      if (sessionId === null) {
        sessionId = readString(event, "id");
        cwd = readString(event, "cwd");
        sessionTime = readTime(event.timestamp);
      }
      continue;
    }
    if (type !== "message") {
      // Landed checkpoints carry the summarized pre-cut content inline, so
      // the summary is indexed as its own turn and keyword search finds
      // pre-cut content without pointer chasing. Pi-only for now: the full
      // text sits in the JSONL already being walked, while the opencode and
      // DSH stores need their own summary mapping (same kept-filter guards
      // recall self-pollution here). Ordinals stay file-scoped by design.
      if (type === "compaction" && typeof event.summary === "string") {
        const summaryText = event.summary.trim();
        if (summaryText !== "") {
          ordinal += 1;
          candidates.push({
            seq: ordinal,
            time: readTime(event.timestamp) || sessionTime,
            kind: "checkpoint",
            text: summaryText,
            resultCallId: null,
          });
        }
      }
      continue;
    }
    const envelope = event.message;
    if (!isRecord(envelope) || typeof envelope.role !== "string") {
      corruptLines += 1;
      continue;
    }
    const time = readTime(event.timestamp) || sessionTime;
    if (envelope.role === "assistant" && Array.isArray(envelope.content)) {
      for (const part of envelope.content) {
        if (
          isRecord(part)
          && part.type === "toolCall"
          && typeof part.name === "string"
          && RECALL_TOOL_NAMES.has(part.name)
          && typeof part.id === "string"
        ) {
          recallCallIds.add(part.id);
        }
      }
      const turnText = joinTextItems(envelope.content).trim();
      if (turnText !== "") {
        ordinal += 1;
        candidates.push({
          seq: ordinal,
          time,
          kind: "assistant",
          text: turnText,
          resultCallId: null,
        });
      }
      continue;
    }
    if (envelope.role === "user") {
      const turnText = joinTextItems(envelope.content).trim();
      if (turnText !== "") {
        ordinal += 1;
        candidates.push({ seq: ordinal, time, kind: "user", text: turnText, resultCallId: null });
      }
      continue;
    }
    if (envelope.role === "toolResult") {
      const turnText = joinTextItems(envelope.content).trim();
      if (turnText !== "") {
        const callId = readString(envelope, "toolCallId");
        ordinal += 1;
        candidates.push({ seq: ordinal, time, kind: "tool", text: turnText, resultCallId: callId });
      }
    }
  }

  if (sessionId === null) {
    return yield* new PiSessionError({ file, reason: "no-header" });
  }

  const records: SessionRecord[] = [];
  let turnsSkipped = 0;
  const storedId = `pi:${sessionId}`;
  const project = normalizeProject(cwd, slug);
  for (const turn of candidates) {
    if (
      turn.text.includes(RECALL_CROSS_EXCERPT_HEADER)
      || (turn.resultCallId !== null && recallCallIds.has(turn.resultCallId))
    ) {
      turnsSkipped += 1;
      continue;
    }
    records.push({
      harness: "pi",
      sessionId: storedId,
      project,
      timestamp: turn.time,
      seq: turn.seq,
      kind: turn.kind,
      text: turn.text,
      pointer: `${file}#entry=${turn.seq}`,
      howToPull: `Pi session file ${file}, entry ${turn.seq}`,
    });
  }
  return {
    sessionId,
    records,
    turnsSkipped,
    corruptLines,
    partial: false,
  } satisfies PiFileIngest;
});

// File-reading front end for `ingestPiBytes`: one read, then parse the
// same buffer. Kept for the walk path (`ingestPiSessions`) and tests.
export const ingestPiFile = Effect.fn("ingestPiFile")(function* (file: string, slug: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFile(file);
  return yield* ingestPiBytes(raw, file, slug);
});

// Walk a Pi sessions root for every session log, ingest each, and keep
// going past per-file failures with the reason recorded.
export const ingestPiSessions = Effect.fn("ingestPiSessions")(function* (root: string) {
  const files = (yield* listFiles(root)).filter(entry => entry.relativePath.endsWith(".jsonl"));
  const records: SessionRecord[] = [];
  const filesSkipped: PiFileSkip[] = [];
  let filesRead = 0;
  let turnsSkipped = 0;
  let corruptLines = 0;
  for (const entry of files) {
    const slug = entry.relativePath.split("/")[0] ?? "";
    const result = yield* Effect.result(ingestPiFile(entry.path, slug));
    if (result._tag === "Failure") {
      const failure = result.failure;
      filesSkipped.push({
        file: entry.path,
        reason: failure instanceof PiSessionError ? failure.reason : String(failure),
      });
      continue;
    }
    filesRead += 1;
    records.push(...result.success.records);
    turnsSkipped += result.success.turnsSkipped;
    corruptLines += result.success.corruptLines;
  }
  return {
    records,
    filesRead,
    filesSkipped,
    turnsSkipped,
    corruptLines,
  } satisfies PiIngestSummary;
});

// Full sync over a Pi sessions root. Change detection is two-tiered: a
// cheap stat gate (mtime + size, no content read) skips untouched files,
// then the sha256 of the single read buffer revalidates mtime-only drift
// without parsing. Changed files delete-then-insert their rows under the
// path-derived `pi:` source key. Every discovered path is marked present
// BEFORE ingestion, so a transient parse failure preserves existing rows
// (R4) and the orphan sweep below only deletes sources confirmed absent
// from disk. Expiry deletes turns older than the 30-day backstop relative
// to `now`.
export const syncPiIndex = Effect.fn("syncPiIndex")(function* (
  paths: RecallIndexPaths,
  sessionsRoot: string,
  now: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* ensureRecallIndexPaths(paths);
  const db = yield* Effect.promise(() => openDatabase(paths.sqlite));
  try {
    ensureFileStatColumns(db);
    const entries = (yield* listFiles(sessionsRoot)).filter(entry =>
      entry.relativePath.endsWith(".jsonl"),
    );
    const seen = new Set<string>();
    let filesRead = 0;
    let turnsIndexed = 0;
    const filesSkipped: PiFileSkip[] = [];
    const forgotten = yield* readForgottenIds(paths.forgetLog);
    purgeForgottenTurns(db, forgotten);
    for (const entry of entries) {
      const source = piFileKey(entry.path);
      // Present on disk regardless of ingest outcome (R4): only paths
      // missing from the walk lose their rows in the sweep below.
      seen.add(source);
      const info = yield* fileSystem
        .stat(entry.path)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const mtimeMs =
        info === null || Option.isNone(info.mtime) ? null : info.mtime.value.getTime();
      const size = info === null ? null : Number(info.size);
      const stored = readStoredFileStat(db, source);
      if (
        stored !== null
        && stored.mtimeMs !== null
        && stored.size !== null
        && mtimeMs !== null
        && size !== null
        && stored.mtimeMs === mtimeMs
        && stored.size === size
      ) {
        // Untouched since the last sync: no content read, no parse.
        continue;
      }
      // One read feeds both the fingerprint and the parse (H5).
      const raw = yield* fileSystem.readFile(entry.path);
      const hash = fingerprintBytes(raw);
      if (stored !== null && stored.hash === hash) {
        // Same bytes under a new mtime (rewritten or pre-stat rows):
        // refresh the stat without re-parsing.
        recordFileFingerprint(db, source, hash, mtimeMs, size, now);
        continue;
      }
      const slug = entry.relativePath.split("/")[0] ?? "";
      const result = yield* Effect.result(ingestPiBytes(raw, entry.path, slug));
      if (result._tag === "Failure") {
        const failure = result.failure;
        // The path stays marked seen above, so previously indexed rows
        // survive a transient ingest failure (R4).
        filesSkipped.push({
          file: entry.path,
          reason: failure instanceof PiSessionError ? failure.reason : String(failure),
        });
        continue;
      }
      const kept = result.success.records.filter(record => !forgotten.has(record.sessionId));
      filesRead += 1;
      turnsIndexed += kept.length;
      // IMMEDIATE: same concurrency rationale as the DSH per-file txn —
      // fail on acquisition under `busy_timeout`, never on upgrade.
      db.exec("BEGIN IMMEDIATE");
      try {
        insertTurns(db, kept, source);
        recordFileFingerprint(db, source, hash, mtimeMs, size, now);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Rollback best-effort; the original error carries the failure.
        }
        throw error;
      }
    }
    // Orphan sweep: indexed Pi sources no longer on disk lose their rows.
    // Harness-scoped by construction (`pi:` keys), like the OpenCode sweep.
    const known = db.prepare("SELECT path FROM files WHERE path LIKE 'pi:%'").all() as unknown[];
    let filesRemoved = 0;
    for (const row of known) {
      if (!isRecord(row)) {
        continue;
      }
      const path = typeof row.path === "string" ? row.path : "";
      if (path !== "" && !seen.has(path)) {
        db.prepare("DELETE FROM turns WHERE source_file = ?").run(path);
        db.prepare("DELETE FROM files WHERE path = ?").run(path);
        filesRemoved += 1;
      }
    }
    const cutoff = now - RECALL_RETENTION_MS;
    db.prepare("DELETE FROM turns WHERE CAST(timestamp AS INTEGER) < ?").run(cutoff);
    const expired = db.prepare("SELECT changes() AS n").get();
    const rowsExpired = isRecord(expired) ? coerceNumber(expired.n) : 0;
    return {
      filesRead,
      filesSkipped,
      turnsIndexed,
      filesRemoved,
      rowsExpired,
    };
  } finally {
    db.close();
  }
});

export type PiServices = FileSystem.FileSystem;
