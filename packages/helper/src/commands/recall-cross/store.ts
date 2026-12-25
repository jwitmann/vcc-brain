// Shared sqlite kernel for the recall-cross index (Phase 2). Owns the
// pieces the DSH, OpenCode, and Pi syncs genuinely share — row coercion,
// turn insertion, the index-database opener, schema setup, the retention
// backstop, and the forget tombstones — so the harness syncs cannot drift
// apart. Imports only core types, `effect`, and helper `utils.ts` plus the
// filesystem helper plus `node:crypto` (content fingerprints): never
// `index.ts`, `dsh.ts`, `opencode.ts`, or `pi.ts`, keeping the dependency
// direction one-way.

import { createHash } from "node:crypto";

import type { SessionRecord } from "@jwitmann/vcc-brain-core/recall-cross/types";
import { Effect, FileSystem } from "effect";

import { ensurePrivateDirectory } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import type { RecallIndexPaths } from "./index.ts";

// Retention backstop shared by both harness syncs: turns older than the
// cutoff (evaluated at sync time) are deleted. One spelling only.
export const RECALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Writer wait budget for the shared index. Concurrent explicit `recall-cross
// index` and `forget` runs are separate processes, so two writers can meet
// at once; without a busy timeout the loser fails immediately with
// `SQLITE_BUSY` ("database is locked"). 5s lets a writer wait out the other
// writer's commit; read-only query/recall readers do not need the write lock.
export const RECALL_INDEX_BUSY_TIMEOUT_MS = 5000;

// True when an Effect failure (or thrown value) is SQLite lock contention.
// Inspects `message`, `code`, and one level of `cause`/`error` wrapping:
// Effect surfaces sync throws as `UnknownException` wrappers, so the marker
// is rarely the top-level value. Conservative on purpose — only the two
// SQLite busy markers match, everything else rethrows.
export function isSqliteBusyError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  for (let at = 0; at < queue.length && at < 8; at += 1) {
    const current = queue[at];
    if (typeof current === "string") {
      if (/SQLITE_BUSY|database is locked/i.test(current)) {
        return true;
      }
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (
      typeof record.message === "string"
      && /SQLITE_BUSY|database is locked/i.test(record.message)
    ) {
      return true;
    }
    if (typeof record.code === "string" && /SQLITE_BUSY/i.test(record.code)) {
      return true;
    }
    if (
      typeof record.reason === "string"
      && /SQLITE_BUSY|database is locked/i.test(record.reason)
    ) {
      return true;
    }
    queue.push(record.cause, record.error);
  }
  return false;
}

// Defensive coercion: a corrupt row must never crash a sync.
export function coerceText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function coerceNumber(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export type SqliteDatabase = {
  readonly exec: (sql: string) => void;
  readonly prepare: (sql: string) => {
    readonly get: (...params: unknown[]) => unknown;
    readonly all: (...params: unknown[]) => unknown[];
    readonly run: (...params: unknown[]) => unknown;
  };
  readonly close: () => void;
};

export async function openDatabase(path: string): Promise<SqliteDatabase> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path) as unknown as SqliteDatabase;
  // WAL: readers never block writers and commits append sequentially, so
  // fsync latency stays flat under parallel load (rollback journal
  // serializes whole-db fsyncs, which stalls the suite on rotating disks).
  // `synchronous=NORMAL` with WAL fsyncs at checkpoints instead of every
  // commit: an unclean shutdown may lose the last commits, but the index
  // is a rebuildable cache (corrupt/unreadable still reads as cold and
  // re-syncs), so durability beyond the checkpoint is not required.
  // `busy_timeout` is the concurrency half of WAL: WAL lets readers and
  // writers coexist, but writers still serialize — a second writer must
  // wait, not fail. Explicit index and forget runs collide routinely.
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`PRAGMA busy_timeout=${RECALL_INDEX_BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA synchronous=NORMAL");
  return db;
}

// Pure read handle for query/recall: never switches journal_mode, creates
// WAL sidecars, runs DDL, or writes rows. `query_only` blocks even incidental
// SQL writes on top of the read-only file open flag.
export async function openReadonlyDatabase(path: string): Promise<SqliteDatabase> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path, {
    readOnly: true,
  }) as unknown as SqliteDatabase;
  db.exec("PRAGMA query_only=ON");
  db.exec(`PRAGMA busy_timeout=${RECALL_INDEX_BUSY_TIMEOUT_MS}`);
  return db;
}

export const RECALL_INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  indexed_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS turns USING fts5(
  harness, session_id, project, timestamp, seq, kind, text, pointer, how_to_pull, source_file,
  tokenize = 'trigram'
);
`;

// Enforce 0700 dir / 0600 file at every entry, before any read or write.
// Creation mode does not repair pre-existing looser perms, so the entry
// check does: chmod unconditionally (a no-op when already correct).
export const ensureRecallIndexPaths = Effect.fn("ensureRecallIndexPaths")(function* (
  paths: RecallIndexPaths,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* ensurePrivateDirectory(paths.dir);
  const fileKind = yield* fileSystem.stat(paths.sqlite).pipe(
    Effect.map(info => info.type),
    Effect.catch(() => Effect.succeed(null)),
  );
  if (fileKind === null) {
    const db = yield* Effect.promise(() => openDatabase(paths.sqlite));
    try {
      // One transaction: autocommit-per-statement fsyncs stall under
      // suite load, and a crash mid-DDL must not leave partial tables.
      // IMMEDIATE takes the write lock up front so the timeout above
      // applies to lock acquisition, not to a mid-transaction upgrade.
      db.exec("BEGIN IMMEDIATE");
      db.exec(RECALL_INDEX_SCHEMA);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
  yield* fileSystem.chmod(paths.sqlite, 0o600);
});

// One session's rows delete-then-insert as a statement batch. The caller
// owns the transaction (per-file for DSH, per-db for OpenCode): the batch
// itself is identical, which is why it lives here and not in either sync.
export function insertTurns(
  db: SqliteDatabase,
  turns: readonly SessionRecord[],
  sourceFile: string,
): void {
  db.prepare("DELETE FROM turns WHERE source_file = ?").run(sourceFile);
  const insert = db.prepare(
    "INSERT INTO turns (harness, session_id, project, timestamp, seq, kind, text, pointer, how_to_pull, source_file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const turn of turns) {
    insert.run(
      turn.harness,
      turn.sessionId,
      turn.project,
      turn.timestamp,
      turn.seq,
      turn.kind,
      turn.text,
      turn.pointer,
      turn.howToPull,
      sourceFile,
    );
  }
}

// Content fingerprint shared by the harness syncs: sha256 of the exact
// bytes that were (or will be) parsed, so ingestion and change detection
// never read the file twice (H5).
export function fingerprintBytes(raw: Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex");
}

// Stored content hash for one indexed source, or null when never indexed.
export function storedFileHash(db: SqliteDatabase, path: string): string | null {
  const row = db.prepare("SELECT hash FROM files WHERE path = ?").get(path);
  if (!isRecord(row)) {
    return null;
  }
  const hash = coerceText(row.hash);
  return hash === "" ? null : hash;
}

export type StoredFileStat = {
  readonly hash: string;
  readonly mtimeMs: number | null;
  readonly size: number | null;
};

// Stored fingerprint plus the last-seen filesystem stat for one indexed
// source. Null when never indexed; stat fields are null for rows recorded
// before the stat columns existed.
export function readStoredFileStat(db: SqliteDatabase, source: string): StoredFileStat | null {
  const row = db.prepare("SELECT hash, mtime_ms, size_bytes FROM files WHERE path = ?").get(source);
  if (!isRecord(row)) {
    return null;
  }
  const hash = coerceText(row.hash);
  if (hash === "") {
    return null;
  }
  return {
    hash,
    mtimeMs: typeof row.mtime_ms === "number" ? row.mtime_ms : null,
    size: typeof row.size_bytes === "number" ? row.size_bytes : null,
  };
}

// Cheap unchanged-file gate columns (P1). Nullable so pre-migration rows
// stay valid; `INSERT OR REPLACE` with an explicit column list keeps the
// DSH and OpenCode writers untouched. Duplicate-column errors mean an
// already-migrated index and are the only expected failure here.
export function ensureFileStatColumns(db: SqliteDatabase): void {
  for (const sql of [
    "ALTER TABLE files ADD COLUMN mtime_ms INTEGER",
    "ALTER TABLE files ADD COLUMN size_bytes INTEGER",
  ]) {
    try {
      db.exec(sql);
    } catch {
      // Already migrated; keep the original error out of the sync result.
    }
  }
}

// Repair path for tombstoned sessions (R6): every sync purges rows whose
// session id is in the forget log BEFORE the unchanged-file fast paths, so
// a forget whose row deletion failed (or crashed) self-heals on the next
// sync instead of leaking sensitive history forever through the hash skip.
// No-op when nothing is forgotten.
export function purgeForgottenTurns(db: SqliteDatabase, forgotten: ReadonlySet<string>): void {
  for (const sessionId of forgotten) {
    db.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId);
  }
}

export function recordFileFingerprint(
  db: SqliteDatabase,
  source: string,
  hash: string,
  mtimeMs: number | null,
  size: number | null,
  now: number,
): void {
  db.prepare(
    "INSERT OR REPLACE INTO files (path, hash, mtime_ms, size_bytes, indexed_at) VALUES (?, ?, ?, ?, ?)",
  ).run(source, hash, mtimeMs, size, now);
}

// Forget tombstones: `forget.log` is the audit trail AND the resurrection
// guard. Both syncs consult this set and skip forgotten session ids, so a
// forgotten session stays forgotten until the source itself changes shape
// (there is no un-forget). Lenient parse: a corrupt log line is skipped,
// never fatal.
export const readForgottenIds = Effect.fn("readForgottenIds")(function* (forgetLog: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem
    .readFileString(forgetLog)
    .pipe(Effect.catch(() => Effect.succeed("")));
  const ids = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && typeof parsed.sessionId === "string" && parsed.sessionId !== "") {
        ids.add(parsed.sessionId);
      }
    } catch {
      // Corrupt log line: skip, never fatal.
    }
  }
  return ids;
});
