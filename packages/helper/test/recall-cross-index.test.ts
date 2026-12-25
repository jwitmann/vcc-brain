import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Effect, type FileSystem, Layer, type Path } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import {
  forgetSession,
  RECALL_RETENTION_MS,
  recallCrossIndex,
  recallIndexPaths,
  syncDshIndex,
} from "../src/commands/recall-cross/index.ts";

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

let directory: string;
let sessions: string;

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-recall-cross-index-"));
  sessions = join(directory, "sessions");
  mkdirSync(sessions, { recursive: true });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function frame(lines: ReadonlyArray<Record<string, unknown>>): Buffer {
  return zstdCompressSync(Buffer.from(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`));
}

function header(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "session", version: 4, id, cwd: "/proj", createdAt: NOW, ...extra };
}

function userMessage(seq: number, time: number, text: string): Record<string, unknown> {
  return {
    type: "user/message",
    seq,
    time,
    data: { role: "user", content: [{ type: "text", text }] },
  };
}

function writeSession(
  slug: string,
  name: string,
  lines: ReadonlyArray<Record<string, unknown>>,
): string {
  const dir = join(sessions, slug, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl.zstd");
  writeFileSync(file, frame(lines));
  return file;
}

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(services)));
}

test("builds the index and skips unchanged files on resync", async () => {
  writeSession("proj", "11111111-2222-3333-4444-555555555555", [
    header("abc"),
    userMessage(1, NOW - DAY, "recallable decision"),
    userMessage(2, NOW - DAY, "second turn"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  const first = await run(syncDshIndex(paths, sessions, NOW));
  expect(first.filesRead).toBe(1);
  expect(first.turnsIndexed).toBe(2);
  expect(first.filesSkipped).toEqual([]);
  const second = await run(syncDshIndex(paths, sessions, NOW));
  expect(second.filesRead).toBe(0);
  expect(second.turnsIndexed).toBe(0);
}, 15_000);

test("creates 0700/0600 paths and repairs loose perms", async () => {
  writeSession("proj", "11111111-2222-3333-4444-555555555555", [
    header("abc"),
    userMessage(1, NOW - DAY, "hi"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  expect(statSync(paths.dir).mode & 0o777).toBe(0o700);
  expect(statSync(paths.sqlite).mode & 0o777).toBe(0o600);
  chmodSync(paths.dir, 0o755);
  chmodSync(paths.sqlite, 0o644);
  await run(syncDshIndex(paths, sessions, NOW));
  expect(statSync(paths.dir).mode & 0o777).toBe(0o700);
  expect(statSync(paths.sqlite).mode & 0o777).toBe(0o600);
}, 15_000);

test("expires turns past the 30-day backstop and keeps recent rows", async () => {
  writeSession("proj", "11111111-2222-3333-4444-555555555555", [
    header("abc"),
    userMessage(1, NOW - 31 * DAY, "ancient history"),
    userMessage(2, NOW - 29 * DAY, "recent decision"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  const summary = await run(syncDshIndex(paths, sessions, NOW));
  expect(summary.rowsExpired).toBe(1);
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = db.prepare("SELECT text FROM turns").all() as Array<{ text: string }>;
    expect(rows.map(row => row.text)).toEqual(["recent decision"]);
  } finally {
    db.close();
  }
  expect(RECALL_RETENTION_MS).toBe(30 * DAY);
}, 15_000);

test("forget deletes rows with a log line, unknowns stay silent, mismatches fail", async () => {
  writeSession("proj", "11111111-2222-3333-4444-555555555555", [
    header("abc"),
    userMessage(1, NOW - DAY, "forgettable turn"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  const deleted = await run(forgetSession(paths, "dsh:abc", { now: NOW }));
  expect(deleted.exitCode).toBe(0);
  expect(deleted.output).toBe("deleted 1");
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = db.prepare("SELECT * FROM turns").all() as unknown[];
    expect(rows).toEqual([]);
  } finally {
    db.close();
  }
  const { readFileSync } = await import("node:fs");
  const log = readFileSync(paths.forgetLog, "utf8");
  expect(log).toContain('"sessionId":"dsh:abc"');
  // Stickiness: a resync after forget must not resurrect the session.
  await run(syncDshIndex(paths, sessions, NOW));
  const resynced = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = resynced.prepare("SELECT * FROM turns").all() as unknown[];
    expect(rows).toEqual([]);
  } finally {
    resynced.close();
  }
  const unknown = await run(forgetSession(paths, "dsh:nope", { now: NOW }));
  expect(unknown.exitCode).toBe(0);
  expect(unknown.output).toBe("not-found");
  expect(readFileSync(paths.forgetLog, "utf8")).toBe(log);
  const mismatch = await run(forgetSession(paths, "dsh:abc", { harness: "opencode", now: NOW }));
  expect(mismatch.exitCode).toBe(2);
}, 15_000);

test("forget tombstones before deleting: a failed log write deletes nothing (R6)", async () => {
  writeSession("proj", "33333333-2222-3333-4444-555555555555", [
    header("precious"),
    userMessage(1, NOW - DAY, "do not lose me unless tombstoned"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  // A directory at the log path: the append fails, so the forget must
  // abort with a non-zero exit and leave every row intact.
  mkdirSync(paths.forgetLog, { recursive: true });
  const failed = await run(forgetSession(paths, "dsh:precious", { now: NOW }));
  expect(failed.exitCode).toBe(2);
  expect(failed.output).toContain("tombstone");
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = db.prepare("SELECT text FROM turns").all() as Array<{ text: string }>;
    expect(rows.map(row => row.text)).toEqual(["do not lose me unless tombstoned"]);
  } finally {
    db.close();
  }
}, 15_000);

test("concurrent forgets both land tombstones without losing rows or lines (R6)", async () => {
  writeSession("proj", "44444444-2222-3333-4444-555555555555", [
    header("shared"),
    userMessage(1, NOW - DAY, "forgotten together"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  const [first, second] = await Promise.all([
    run(forgetSession(paths, "dsh:shared", { now: NOW })),
    run(forgetSession(paths, "dsh:shared", { now: NOW })),
  ]);
  expect(first.exitCode).toBe(0);
  expect(second.exitCode).toBe(0);
  const { readFileSync } = await import("node:fs");
  const lines = readFileSync(paths.forgetLog, "utf8")
    .split("\n")
    .filter(line => line.includes('"sessionId":"dsh:shared"'));
  // Append-only: neither concurrent forget clobbers the other's line.
  expect(lines.length).toBe(2);
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = db.prepare("SELECT * FROM turns").all() as unknown[];
    expect(rows).toEqual([]);
  } finally {
    db.close();
  }
}, 15_000);

test("an unchanged sync purges tombstoned rows that survived a failed delete (R6)", async () => {
  writeSession("proj", "66666666-2222-3333-4444-555555555555", [
    header("sticky"),
    userMessage(1, NOW - DAY, "sensitive history"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  const deleted = await run(forgetSession(paths, "dsh:sticky", { now: NOW }));
  expect(deleted.exitCode).toBe(0);
  // Simulate the delete-failure aftermath: the tombstone exists but the
  // rows survived, with the source fingerprint unchanged so the file takes
  // the unchanged fast path on the next sync.
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  const file = join(
    sessions,
    "proj",
    "66666666-2222-3333-4444-555555555555",
    "session.v4.jsonl.zstd",
  );
  db.prepare(
    "INSERT INTO turns (harness, session_id, project, timestamp, seq, kind, text, pointer, how_to_pull, source_file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("dsh", "dsh:sticky", "proj", NOW - DAY, 1, "user", "sensitive history", "p", "pull", file);
  // The source fingerprint survived too (the delete failed before the
  // files-row cleanup), so the next sync takes the unchanged fast path.
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  db.prepare("INSERT OR REPLACE INTO files (path, hash, indexed_at) VALUES (?, ?, ?)").run(
    file,
    hash,
    NOW,
  );
  db.close();
  expect(readFileSync(paths.forgetLog, "utf8")).toContain('"sessionId":"dsh:sticky"');
  const second = await run(syncDshIndex(paths, sessions, NOW));
  expect(second.filesRead).toBe(0);
  const after = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = after.prepare("SELECT * FROM turns WHERE session_id = 'dsh:sticky'").all();
    expect(rows).toEqual([]);
  } finally {
    after.close();
  }
}, 15_000);

test("matching mtime and size skips content read on DSH resync", async () => {
  const file = writeSession("proj", "77777777-2222-3333-4444-555555555555", [
    header("stat-gate"),
    userMessage(1, NOW - DAY, "stat gate durable decision"),
  ]);
  const pinned = new Date(1_700_000_000_000);
  utimesSync(file, pinned, pinned);
  const size = statSync(file).size;
  const paths = recallIndexPaths(join(directory, "home"));
  const first = await run(syncDshIndex(paths, sessions, NOW));
  expect(first.filesRead).toBe(1);
  const mtimeMs = statSync(file).mtimeMs;

  // Same byte length and pinned mtime, but garbage zstd bytes: the stat
  // gate must skip the file before reading, so no ingest error is recorded
  // and the stored rows survive. (Make-style mtime+size tradeoff, as in Pi.)
  writeFileSync(file, Buffer.alloc(size, 0x61));
  utimesSync(file, pinned, pinned);
  expect(statSync(file).mtimeMs).toBe(mtimeMs);
  expect(statSync(file).size).toBe(size);
  const second = await run(syncDshIndex(paths, sessions, NOW + 1000));
  expect(second.filesSkipped).toEqual([]);
  expect(second.filesRead).toBe(0);

  // Real growth changes size, so the gate opens and indexes the new turn.
  writeSession("proj", "77777777-2222-3333-4444-555555555555", [
    header("stat-gate"),
    userMessage(1, NOW - DAY, "stat gate durable decision"),
    userMessage(2, NOW - DAY + 1, "appended fresh quasar turn"),
  ]);
  const third = await run(syncDshIndex(paths, sessions, NOW + 2000));
  expect(third.filesRead).toBe(1);
  expect(third.filesSkipped).toEqual([]);
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(paths.sqlite);
  try {
    const rows = db
      .prepare("SELECT text FROM turns WHERE session_id = 'dsh:stat-gate' ORDER BY seq")
      .all();
    expect(rows.map(row => (row as { text: string }).text)).toEqual([
      "stat gate durable decision",
      "appended fresh quasar turn",
    ]);
  } finally {
    db.close();
  }
}, 15_000);

test("recallCrossIndex skips a live lock and reclaims a dead-PID lock cleanly", async () => {
  writeSession("proj", "88888888-2222-3333-4444-555555555555", [
    header("locked"),
    userMessage(1, NOW - DAY, "locked index test turn"),
  ]);
  const context = {
    cwd: directory,
    home: join(directory, "home"),
    xdgConfigHome: null,
    version: "test",
  };
  const paths = recallIndexPaths(context.home);
  mkdirSync(paths.dir, { recursive: true });
  const lockFile = `${paths.dir}/index.lock`;
  writeFileSync(lockFile, `${process.pid}`);

  const skipped = await run(recallCrossIndex(context, sessions, NOW));
  expect(skipped.exitCode).toBe(0);
  expect(skipped.output).toContain("already in progress");
  expect(existsSync(lockFile)).toBe(true);

  // Dead pid (exceeds Linux pid_max): lock is reclaimed, sync runs, and the
  // lock file is released when indexing finishes.
  writeFileSync(lockFile, "2147483647");
  const ran = await run(recallCrossIndex(context, sessions, NOW));
  expect(ran.exitCode).toBe(0);
  expect(ran.output).toContain("Indexed ");
  expect(existsSync(lockFile)).toBe(false);
}, 30_000);
