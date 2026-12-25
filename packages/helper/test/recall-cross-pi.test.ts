import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Effect, FileSystem, Layer, type Path } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { forgetSession, recallIndexPaths } from "../src/commands/recall-cross/index.ts";
import {
  ingestPiFile,
  ingestPiSessions,
  PiSessionError,
  piFileKey,
  syncPiIndex,
} from "../src/commands/recall-cross/pi.ts";
import { recallSessionTurns } from "../src/commands/recall-cross/query.ts";

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-recall-cross-pi-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(services)));
}

function sessionFile(lines: ReadonlyArray<Record<string, unknown>>): string {
  return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

function header(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "session",
    version: 3,
    id,
    timestamp: "2026-11-29T07:59:48.739Z",
    cwd: "/home/user/proj",
    ...extra,
  };
}

function userMessage(text: string): Record<string, unknown> {
  return {
    type: "message",
    id: "a1",
    timestamp: "2026-11-29T08:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  };
}

function assistantMessage(content: unknown): Record<string, unknown> {
  return {
    type: "message",
    id: "a2",
    timestamp: "2026-11-29T08:00:01.000Z",
    message: { role: "assistant", content, timestamp: 2 },
  };
}

function toolResultMessage(toolCallId: string, text: string): Record<string, unknown> {
  return {
    type: "message",
    id: "a3",
    timestamp: "2026-11-29T08:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId,
      isError: false,
      content: [{ type: "text", text }],
      timestamp: 3,
    },
  };
}

test("ingests user, assistant, and tool-result text with ordinal seqs", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-one"),
      userMessage("how do I restart pi"),
      assistantMessage([{ type: "text", text: "run the resume command" }]),
      toolResultMessage("call-1", "session list output"),
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => [record.kind, record.seq, record.text])).toEqual([
    ["user", 1, "how do I restart pi"],
    ["assistant", 2, "run the resume command"],
    ["tool", 3, "session list output"],
  ]);
  expect(result.records[0]?.sessionId).toBe("pi:sess-one");
  expect(result.records[0]?.harness).toBe("pi");
  expect(result.records[0]?.project).toBe("proj");
  expect(result.records[0]?.pointer).toBe(`${file}#entry=1`);
});

test("skips system prompts and control entries, counts corrupt lines", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-two"),
      {
        type: "message",
        id: "s1",
        timestamp: "2026-11-29T08:00:00.000Z",
        message: { role: "system", content: "You are a coding assistant", timestamp: 0 },
      },
      { type: "model_change", id: "m1", timestamp: "2026-11-29T08:00:00.000Z" },
      "not-json",
      userMessage("hello"),
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => record.text)).toEqual(["hello"]);
  expect(result.corruptLines).toBe(1);
});

test("excludes recall tool traffic and excerpt-carrying turns", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-three"),
      assistantMessage([
        { type: "toolCall", id: "r1", name: "vcc-brain-search-sessions", arguments: {} },
      ]),
      toolResultMessage("r1", "past turns here"),
      toolResultMessage("other", "real output"),
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => record.text)).toEqual(["real output"]);
  expect(result.turnsSkipped).toBe(1);
});

test("fails files without a header or with the wrong version", async () => {
  const noHeader = join(directory, "no-header.jsonl");
  writeFileSync(noHeader, sessionFile([userMessage("orphan")]));
  const missing = await run(ingestPiFile(noHeader, "slug").pipe(Effect.result));
  if (missing._tag === "Failure" && missing.failure instanceof PiSessionError) {
    expect(missing.failure.reason).toBe("no-header");
  } else {
    expect.unreachable("expected a no-header PiSessionError");
  }
  const badVersion = join(directory, "bad-version.jsonl");
  writeFileSync(badVersion, sessionFile([header("x", { version: 99 })]));
  const versioned = await run(ingestPiFile(badVersion, "slug").pipe(Effect.result));
  if (versioned._tag === "Failure" && versioned.failure instanceof PiSessionError) {
    expect(versioned.failure.reason).toBe("unsupported-version");
  } else {
    expect.unreachable("expected an unsupported-version PiSessionError");
  }
});

test("walks slug directories and falls back to the slug for project", async () => {
  const nested = join(directory, "myslug");
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    join(nested, "2026-11-29T08-00-00-000Z_abc.jsonl"),
    sessionFile([header("uuid-pi", { cwd: null }), userMessage("nested layout")]),
  );
  const summary = await run(ingestPiSessions(directory));
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.records.map(record => record.text)).toEqual(["nested layout"]);
  expect(summary.records[0]?.project).toBe("myslug");
});

test("piFileKey is path-derived: stable without the session id", () => {
  const a = piFileKey("/x/sessions/s.jsonl");
  const b = piFileKey("/y/sessions/s.jsonl");
  expect(a.startsWith("pi:s.jsonl:")).toBe(true);
  expect(a).toBe(piFileKey("/x/sessions/s.jsonl"));
  expect(a).not.toBe(b);
});

test("forget tombstone purges rows even when the file is unchanged", async () => {
  const home = join(directory, "home");
  const roots = join(home, ".pi", "agent", "sessions", "slug");
  mkdirSync(roots, { recursive: true });
  writeFileSync(
    join(roots, "s.jsonl"),
    sessionFile([header("doomed"), userMessage("durable knowledge")]),
  );
  const paths = recallIndexPaths(home);
  const sessionsRoot = join(home, ".pi", "agent", "sessions");
  const first = await run(syncPiIndex(paths, sessionsRoot, 1000));
  expect(first.turnsIndexed).toBe(1);
  const deleted = await run(forgetSession(paths, "pi:doomed", { now: 1000 }));
  expect(deleted.output).toBe("deleted 1");
  // File unchanged: the fingerprint skip must still purge forgotten rows —
  // the session pulls as not-found, not just as zero new turns.
  const second = await run(syncPiIndex(paths, sessionsRoot, 1000));
  expect(second.turnsIndexed).toBe(0);
  const pulled = await run(
    recallSessionTurns(paths, sessionsRoot, "pi:doomed", null, 1000, home, null, null),
  );
  expect(pulled.output).toContain("not-found");
}, 60000);

function compactionEntry(summary: unknown): Record<string, unknown> {
  return {
    type: "compaction",
    id: "c1",
    timestamp: "2026-11-29T08:00:03.000Z",
    summary,
    firstKeptEntryId: "a3",
    tokensBefore: 9000,
  };
}

test("indexes the compaction summary as a checkpoint turn", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-cut"),
      userMessage("before the cut"),
      compactionEntry("earlier work: restarted pi via resume"),
      userMessage("after the cut"),
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => [record.kind, record.seq, record.text])).toEqual([
    ["user", 1, "before the cut"],
    ["checkpoint", 2, "earlier work: restarted pi via resume"],
    ["user", 3, "after the cut"],
  ]);
});

test("skips compaction entries without a usable summary", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-empty"),
      userMessage("hello"),
      compactionEntry(""),
      compactionEntry(42),
      { type: "compaction", id: "c3", timestamp: "2026-11-29T08:00:04.000Z" },
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => [record.kind, record.seq])).toEqual([["user", 1]]);
});

test("skips checkpoint summaries carrying recall excerpts", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(
    file,
    sessionFile([
      header("sess-excerpt"),
      userMessage("hello"),
      compactionEntry("[vcc-brain-recall-excerpt] pasted recall output"),
      userMessage("world"),
    ]),
  );
  const result = await run(ingestPiFile(file, "slug"));
  expect(result.records.map(record => record.text)).toEqual(["hello", "world"]);
  expect(result.turnsSkipped).toBe(1);
});

test("coerceKind round-trips checkpoint and defaults corrupt kinds to user", async () => {
  const { coerceKind } = await import("../src/commands/recall-cross/index.ts");
  expect(coerceKind("checkpoint")).toBe("checkpoint");
  expect(coerceKind("tool")).toBe("tool");
  expect(coerceKind("assistant")).toBe("assistant");
  expect(coerceKind("user")).toBe("user");
  expect(coerceKind("bogus")).toBe("user");
  expect(coerceKind(null)).toBe("user");
});

// Phase 4 (H5/P1): an unchanged second sync parses nothing. The stat gate
// (mtime/size) skips the file before any content read; a stat change with
// identical bytes revalidates by hash without re-parsing.
test("unchanged second sync parses nothing and indexes nothing", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(file, sessionFile([header("steady"), userMessage("stable knowledge")]));
  const paths = recallIndexPaths(join(directory, "home"));
  const parseSpy = vi.spyOn(JSON, "parse");
  try {
    const first = await run(syncPiIndex(paths, directory, 1000));
    expect(first.turnsIndexed).toBe(1);
    expect(parseSpy.mock.calls.length).toBeGreaterThan(0);
    parseSpy.mockClear();
    const second = await run(syncPiIndex(paths, directory, 2000));
    expect(second.filesRead).toBe(0);
    expect(second.turnsIndexed).toBe(0);
    expect(parseSpy.mock.calls.length).toBe(0);
  } finally {
    parseSpy.mockRestore();
  }
}, 60000);

test("same bytes under a new mtime revalidate by hash without re-parsing", async () => {
  const file = join(directory, "s.jsonl");
  const bytes = sessionFile([header("steady"), userMessage("stable knowledge")]);
  writeFileSync(file, bytes);
  const paths = recallIndexPaths(join(directory, "home"));
  const first = await run(syncPiIndex(paths, directory, 1000));
  expect(first.turnsIndexed).toBe(1);
  // Rewrite identical bytes: mtime moves, size and hash do not.
  writeFileSync(file, bytes);
  const parseSpy = vi.spyOn(JSON, "parse");
  try {
    const second = await run(syncPiIndex(paths, directory, 2000));
    expect(second.filesRead).toBe(0);
    expect(parseSpy.mock.calls.length).toBe(0);
  } finally {
    parseSpy.mockRestore();
  }
}, 60000);

test("matching stat trusts the stored rows even when content is forged", async () => {
  const home = join(directory, "home");
  const roots = join(home, ".pi", "agent", "sessions", "slug");
  mkdirSync(roots, { recursive: true });
  const file = join(roots, "s.jsonl");
  writeFileSync(file, sessionFile([header("steady"), userMessage("stable knowledge")]));
  // Pin the mtime to whole seconds: utimesSync restores ms precision, so
  // the stored and restored stats must agree exactly for the gate to hit.
  const pinned = new Date(1_700_000_000_000);
  utimesSync(file, pinned, pinned);
  const paths = recallIndexPaths(home);
  const sessionsRoot = join(home, ".pi", "agent", "sessions");
  await run(syncPiIndex(paths, sessionsRoot, 1000));
  const mtimeMs = statSync(file).mtimeMs;
  // Same-size garbage under the original mtime: the metadata gate (mtime +
  // size, the documented make-style soundness tradeoff) skips the file, so
  // the stored rows survive and nothing is parsed or skipped.
  const forged = "x".repeat(
    sessionFile([header("steady"), userMessage("stable knowledge")]).length,
  );
  writeFileSync(file, forged);
  utimesSync(file, pinned, pinned);
  expect(statSync(file).mtimeMs).toBe(mtimeMs);
  const parseSpy = vi.spyOn(JSON, "parse");
  try {
    const second = await run(syncPiIndex(paths, sessionsRoot, 2000));
    expect(second.filesSkipped).toEqual([]);
    expect(second.filesRead).toBe(0);
    expect(parseSpy.mock.calls.length).toBe(0);
    const pulled = await run(
      recallSessionTurns(paths, sessionsRoot, "pi:steady", null, 2000, home, null, null),
    );
    expect(pulled.output).toContain("stable knowledge");
  } finally {
    parseSpy.mockRestore();
  }
}, 60000);

// Phase 4 (R4): a file that fails ingestion after a good sync keeps its rows.
// Discovery marks the path present even when parsing fails, so the orphan
// sweep only deletes sources confirmed absent from disk.
test("failed ingestion preserves previously indexed rows", async () => {
  const home = join(directory, "home");
  const roots = join(home, ".pi", "agent", "sessions", "slug");
  mkdirSync(roots, { recursive: true });
  const file = join(roots, "s.jsonl");
  writeFileSync(file, sessionFile([header("fragile"), userMessage("durable knowledge")]));
  const paths = recallIndexPaths(home);
  const sessionsRoot = join(home, ".pi", "agent", "sessions");
  const first = await run(syncPiIndex(paths, sessionsRoot, 1000));
  expect(first.turnsIndexed).toBe(1);
  writeFileSync(file, sessionFile([userMessage("header lost")]));
  const second = await run(syncPiIndex(paths, sessionsRoot, 2000));
  expect(second.filesSkipped).toHaveLength(1);
  const pulled = await run(
    recallSessionTurns(paths, sessionsRoot, "pi:fragile", null, 2000, home, null, null),
  );
  expect(pulled.output).toContain("durable knowledge");
}, 60000);

test("defaultPiSessionsRoot honors PI_CODING_AGENT_DIR", async () => {
  const { defaultPiSessionsRoot } = await import("../src/commands/recall-cross/pi.ts");
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    delete process.env.PI_CODING_AGENT_DIR;
    expect(defaultPiSessionsRoot("/home/u")).toBe("/home/u/.pi/agent/sessions");
    process.env.PI_CODING_AGENT_DIR = "/custom/agent";
    expect(defaultPiSessionsRoot("/home/u")).toBe("/custom/agent/sessions");
    process.env.PI_CODING_AGENT_DIR = "~/roaming";
    expect(defaultPiSessionsRoot("/home/u")).toBe("/home/u/roaming/sessions");
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
  }
});

test("a changed file is read exactly once for both hashing and parsing (H5)", async () => {
  const file = join(directory, "s.jsonl");
  writeFileSync(file, sessionFile([header("single-buffer"), userMessage("first turn")]));
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncPiIndex(paths, directory, 1000));
  writeFileSync(
    file,
    sessionFile([header("single-buffer"), userMessage("first turn"), userMessage("appended turn")]),
  );
  let reads = 0;
  const second = await Effect.runPromise(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const counting = {
        ...fileSystem,
        readFile: (path: string) => {
          if (path === file) {
            reads += 1;
          }
          return fileSystem.readFile(path);
        },
      };
      return yield* syncPiIndex(paths, directory, 2000).pipe(
        Effect.provideService(FileSystem.FileSystem, counting),
      );
    }).pipe(Effect.provide(services)),
  );
  expect(second.turnsIndexed).toBe(2);
  expect(reads).toBe(1);
}, 60000);
