// Shared sqlite kernel for the recall-cross index (Phase 2). Owns the
// pieces the DSH, OpenCode, and Pi syncs genuinely share — row coercion,
// turn insertion, the index-database opener, schema setup, the retention
// backstop, and the forget tombstones — so the harness syncs cannot drift
// apart. Imports only core types, `effect`, and helper `utils.ts` plus the
// filesystem helper: never `index.ts`, `dsh.ts`, `opencode.ts`, or `pi.ts`,
// keeping the dependency direction one-way.

import type { SessionRecord } from "@jwitmann/vcc-brain-core/recall-cross/types";
import { Effect, FileSystem } from "effect";

import { ensurePrivateDirectory } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import type { RecallIndexPaths } from "./index.ts";

// Retention backstop shared by both harness syncs: turns older than the
// cutoff (evaluated at sync time) are deleted. One spelling only.
export const RECALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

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
  return new sqlite.DatabaseSync(path) as unknown as SqliteDatabase;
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
      db.exec(RECALL_INDEX_SCHEMA);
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
