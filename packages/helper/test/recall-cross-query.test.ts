import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { RECALL_CROSS_EXCERPT_HEADER } from "@jwitmann/vcc-brain-core/recall-cross/ranking";
import { Effect, type FileSystem, Layer, type Path } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import { recallIndexPaths, syncDshIndex } from "../src/commands/recall-cross/index.ts";
import { defaultPiSessionsRoot, syncPiIndex } from "../src/commands/recall-cross/pi.ts";
import {
  queryRecall,
  recallCrossQuery,
  recallCrossRecall,
  recallSessionTurns,
} from "../src/commands/recall-cross/query.ts";

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

let directory: string;
let sessions: string;

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-recall-cross-query-"));
  sessions = join(directory, "sessions");
  mkdirSync(sessions, { recursive: true });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function frame(lines: ReadonlyArray<Record<string, unknown>>): Buffer {
  return zstdCompressSync(Buffer.from(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`));
}

function header(id: string, cwd = "/proj"): Record<string, unknown> {
  return { type: "session", version: 4, id, cwd, createdAt: NOW };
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
): void {
  const dir = join(sessions, slug, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.v4.jsonl.zstd"), frame(lines));
}

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(services)));
}

test("MATCH hits return ranked excerpts with the header", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, "the deploy decision was blue-green"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["deploy", "blue-green"],
        project: "proj",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.hits).toHaveLength(1);
  expect(result.output).toContain(RECALL_CROSS_EXCERPT_HEADER);
  expect(result.output).toContain("dsh:abc");
}, 15_000);

test("query excerpts mask secret values at render, index stays raw", async () => {
  const secret = `ghp_${"b".repeat(36)}`;
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, `the deploy token ${secret} was rotated`),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["deploy", "rotated"],
        project: "proj",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.hits).toHaveLength(1);
  // The stored record stays raw on disk (0700/0600); the derived excerpt is
  // cut from scrubbed text, so even the in-memory hit carries no raw value
  // into the model-bound output.
  expect(result.hits[0]?.record.text).toContain(secret);
  expect(result.hits[0]?.excerpt).not.toContain(secret);
  expect(result.output).toContain(RECALL_CROSS_EXCERPT_HEADER);
  expect(result.output).not.toContain(secret);
}, 15_000);

test("punctuation queries fall back to instr and still hit", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, "config value (debug=true) shipped"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["(debug=true)"],
        project: "proj",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.hits).toHaveLength(1);
}, 15_000);

test("out-of-scope projects report cleanly", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, "lonely decision here"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["lonely"],
        project: "elsewhere",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toBe("No matching turns in scope.");
}, 15_000);

test("missing index reports background building, never an index command", async () => {
  const paths = recallIndexPaths(join(directory, "home"));
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["anything"],
        project: "proj",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("background");
  expect(result.output).not.toContain("recall-cross");
});

test("mutual peers widen scope across projects via projectDir", async () => {
  const alphaDir = join(directory, "alpha");
  const betaDir = join(directory, "beta");
  for (const dir of [alphaDir, betaDir]) {
    mkdirSync(join(dir, ".vcc-brain"), { recursive: true });
  }
  const link = (from: string, to: string): void => {
    writeFileSync(join(from, ".vcc-brain", "config.json"), JSON.stringify({ peers: [to] }));
  };
  link(alphaDir, betaDir);
  link(betaDir, alphaDir);
  writeSession("s", "aaaaaaaa-1111-2222-3333-444444444444", [
    header("aaa", alphaDir),
    userMessage(1, NOW - DAY, "quasarfalcon migration plan"),
  ]);
  writeSession("s", "bbbbbbbb-1111-2222-3333-444444444444", [
    header("bbb", betaDir),
    userMessage(1, NOW - DAY, "quasarfalcon rollback plan"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const context = {
    cwd: alphaDir,
    home: join(directory, "home"),
    xdgConfigHome: null,
    version: "test",
  };
  const mutual = await run(
    recallCrossQuery(
      context,
      ["quasarfalcon"],
      {
        project: "alpha",
        projectDir: alphaDir,
        root: sessions,
        now: NOW,
      },
      null,
    ),
  );
  expect(mutual.exitCode).toBe(0);
  expect(mutual.output).toContain("dsh:aaa");
  expect(mutual.output).toContain("dsh:bbb");

  writeFileSync(join(betaDir, ".vcc-brain", "config.json"), JSON.stringify({ peers: [] }));
  const oneSided = await run(
    recallCrossQuery(
      context,
      ["quasarfalcon"],
      {
        project: "alpha",
        projectDir: alphaDir,
        root: sessions,
        now: NOW,
      },
      null,
    ),
  );
  expect(oneSided.exitCode).toBe(0);
  expect(oneSided.output).toContain("dsh:aaa");
  expect(oneSided.output).not.toContain("dsh:bbb");
}, 15_000);

test("recall restores a session's turns and filters by seq", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, "first decision"),
    userMessage(2, NOW - DAY, "second decision"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const full = await run(
    recallSessionTurns(paths, sessions, "dsh:abc", null, NOW, join(directory, "home"), null, null),
  );
  expect(full.exitCode).toBe(0);
  expect(full.output).toContain("first decision");
  expect(full.output).toContain("second decision");
  const single = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:abc",
      { kind: "single", seq: 2 },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(single.exitCode).toBe(0);
  expect(single.output).not.toContain("first decision");
  expect(single.output).toContain("second decision");
  const missing = await run(
    recallSessionTurns(paths, sessions, "dsh:nope", null, NOW, join(directory, "home"), null, null),
  );
  expect(missing.exitCode).toBe(0);
  expect(missing.output).toBe("not-found");
}, 15_000);

test("recall scrubs secrets at the source, both pull shapes", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("abc", "/proj"),
    userMessage(1, NOW - DAY, 'deploy key AWS_KEY="AKIAIOSFODNN7EXAMPLE" here'),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const full = await run(
    recallSessionTurns(paths, sessions, "dsh:abc", null, NOW, join(directory, "home"), null, null),
  );
  expect(full.exitCode).toBe(0);
  expect(full.output).not.toContain("AKIAIOSFODNN7EXAMPLE");
  const single = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:abc",
      { kind: "single", seq: 1 },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(single.exitCode).toBe(0);
  expect(single.output).not.toContain("AKIAIOSFODNN7EXAMPLE");
}, 15_000);

// Fresh machine: the query itself never builds the index inline, never
// creates the sqlite file, and returns a background-building reply while
// (with a real spawner) a detached index run is kicked off.
test("query wrapper builds in background on fresh machine without inline index", async () => {
  const home = join(directory, "fresh-home");
  const paths = recallIndexPaths(home);
  const context = { cwd: directory, home, xdgConfigHome: null, version: "test" };
  const result = await run(
    recallCrossQuery(
      context,
      ["anything"],
      {
        project: "proj",
        peers: [],
        root: sessions,
        now: NOW,
      },
      null,
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("background");
  expect(result.output).not.toContain("recall-cross");
  expect(existsSync(paths.sqlite)).toBe(false);
});

test("recall wrapper builds in background on fresh machine without inline index", async () => {
  const home = join(directory, "fresh-home");
  const paths = recallIndexPaths(home);
  const context = { cwd: directory, home, xdgConfigHome: null, version: "test" };
  const result = await run(
    recallCrossRecall(context, "pi:nothing", null, sessions, NOW, null, null, null),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("background");
  expect(result.output).not.toContain("recall-cross");
  expect(existsSync(paths.sqlite)).toBe(false);
});

test("query wrapper spawns a detached background index throttled and skipped while locked", async () => {
  const home = join(directory, "kick-home");
  const context = { cwd: directory, home, xdgConfigHome: null, version: "test" };
  const calls: { command: string; args: readonly string[]; options: unknown }[] = [];
  let unrefs = 0;
  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: { readonly detached: true; readonly stdio: "ignore" },
  ) => {
    calls.push({ command, args, options });
    return {
      on: () => ({}),
      unref: () => {
        unrefs += 1;
      },
    };
  };
  const first = await run(
    recallCrossQuery(context, ["anything"], { root: sessions, now: NOW }, fakeSpawn),
  );
  expect(first.exitCode).toBe(0);
  expect(calls.length).toBe(1);
  expect(calls[0]?.command).toBe(process.execPath);
  expect(calls[0]?.args).toEqual([process.argv[1], "recall-cross", "index", "--root", sessions]);
  expect(calls[0]?.options).toEqual({ detached: true, stdio: "ignore" });
  expect(unrefs).toBe(1);

  // Second query inside the throttle window must not spawn again.
  await run(
    recallCrossRecall(context, "dsh:abc", null, sessions, NOW + 5000, null, null, fakeSpawn),
  );
  expect(calls.length).toBe(1);

  // After the interval, a refresh kicks again — unless a live indexer holds
  // the single-flight lock.
  const paths = recallIndexPaths(home);
  writeFileSync(`${paths.dir}/index.lock`, `${process.pid}`);
  await run(
    recallCrossQuery(context, ["anything"], { root: sessions, now: NOW + 60_000 }, fakeSpawn),
  );
  expect(calls.length).toBe(1);
  rmSync(`${paths.dir}/index.lock`, { force: true });
  await run(
    recallCrossQuery(context, ["anything"], { root: sessions, now: NOW + 60_000 }, fakeSpawn),
  );
  expect(calls.length).toBe(2);
}, 15_000);

// Phase 4 (P1.4): harness selection controls synchronization. A Pi-only
// query must succeed even when the DSH sessions root is unusable, proving
// no DSH (or OpenCode) sync runs on that path.
test("pi-only query never invokes the DSH sync", async () => {
  const home = join(directory, "home");
  const piRoot = defaultPiSessionsRoot(home);
  mkdirSync(piRoot, { recursive: true });
  writeFileSync(
    join(piRoot, "s.jsonl"),
    `${[
      {
        type: "session",
        version: 3,
        id: "solo",
        timestamp: "2026-11-29T08:00:00.000Z",
        cwd: "/proj",
      },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-11-29T08:00:01.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "zephyrquail deploy notes" }],
          timestamp: 1,
        },
      },
    ]
      .map(line => JSON.stringify(line))
      .join("\n")}\n`,
  );
  const paths = recallIndexPaths(home);
  await run(syncPiIndex(paths, piRoot, 1000));
  // A file, not a directory: any DSH sync attempt fails loudly.
  const badDshRoot = join(directory, "not-a-directory");
  writeFileSync(badDshRoot, "nope");
  const result = await run(
    queryRecall(
      paths,
      badDshRoot,
      {
        keywords: ["zephyrquail"],
        project: "proj",
        peers: [],
        harness: "pi",
        now: 1000,
        redactPolicy: null,
      },
      home,
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("zephyrquail");
}, 60000);

test("pi-prefixed recall never invokes the DSH sync", async () => {
  const home = join(directory, "home");
  const piRoot = defaultPiSessionsRoot(home);
  mkdirSync(piRoot, { recursive: true });
  writeFileSync(
    join(piRoot, "s.jsonl"),
    `${[
      {
        type: "session",
        version: 3,
        id: "solo",
        timestamp: "2026-11-29T08:00:00.000Z",
        cwd: "/proj",
      },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-11-29T08:00:01.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "recallable knowledge" }],
          timestamp: 1,
        },
      },
    ]
      .map(line => JSON.stringify(line))
      .join("\n")}\n`,
  );
  const paths = recallIndexPaths(home);
  await run(syncPiIndex(paths, piRoot, 1000));
  const badDshRoot = join(directory, "not-a-directory");
  writeFileSync(badDshRoot, "nope");
  const result = await run(
    recallSessionTurns(paths, badDshRoot, "pi:solo", null, 1000, home, null, null),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("recallable knowledge");
}, 60000);

test("openReadonlyDatabase enforces query_only at the SQL layer", async () => {
  const { openReadonlyDatabase } = await import("../src/commands/recall-cross/store.ts");
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const db = await openReadonlyDatabase(paths.sqlite);
  try {
    expect(() => db.exec("CREATE TABLE nope(x)")).toThrow();
    expect(Object.values(db.prepare("PRAGMA query_only").get() as object)[0]).toBe(1);
  } finally {
    db.close();
  }
}, 15_000);

test("long sessions pull bounded pages with range and continuation metadata (Q3/R2)", async () => {
  const lines = [header("big", "/proj")];
  for (let seq = 1; seq <= 250; seq += 1) {
    lines.push(userMessage(seq, NOW - DAY, `turn number ${seq} records the quarry decision`));
  }
  writeSession("s", "22222222-2222-3333-4444-555555555555", lines);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  // Unspecified: the first 200 turns plus the returned range, total, and
  // the next fromSeq. No silent newest-50 omission.
  const first = await run(
    recallSessionTurns(paths, sessions, "dsh:big", null, NOW, join(directory, "home"), null, null),
  );
  expect(first.exitCode).toBe(0);
  expect(first.output).toContain("turn number 1 records");
  expect(first.output).toContain("turn number 200 records");
  expect(first.output).not.toContain("turn number 201 records");
  expect(first.output).toContain("[dsh:big range 1-200 of 250, next fromSeq=201]");
  // Explicit continuation: the rest, with no further next marker.
  const rest = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:big",
      { kind: "range", fromSeq: 201, toSeq: null },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(rest.exitCode).toBe(0);
  expect(rest.output).toContain("turn number 201 records");
  expect(rest.output).toContain("turn number 250 records");
  expect(rest.output).toContain("[dsh:big range 201-250 of 250]");
  expect(rest.output).not.toContain("next fromSeq");
  // Explicit closed range: exactly the slice, still labeled.
  const slice = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:big",
      { kind: "range", fromSeq: 50, toSeq: 60 },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(slice.exitCode).toBe(0);
  expect(slice.output).toContain("turn number 50 records");
  expect(slice.output).toContain("turn number 60 records");
  expect(slice.output).not.toContain("turn number 49 records");
  expect(slice.output).not.toContain("turn number 61 records");
  expect(slice.output).toContain("[dsh:big range 50-60 of 250]");
  // Past the end: clean not-found, never an empty page with a footer.
  const past = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:big",
      { kind: "range", fromSeq: 251, toSeq: null },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(past.output).toContain("not-found");
}, 60000);

test("a duplicate-seq group never splits across page boundaries", async () => {
  const lines = [header("dupseq", "/proj")];
  for (let seq = 1; seq <= 250; seq += 1) {
    lines.push(userMessage(seq, NOW - DAY + seq, `turn ${seq} quarry notes`));
  }
  // Two tool rows sharing the boundary seq: rows 200 and 201 both seq 200.
  lines[200] = userMessage(200, NOW - DAY + 200, "boundary parent message");
  lines.splice(201, 0, userMessage(200, NOW - DAY + 201, "boundary sibling tool turn"));
  writeSession("s", "55555555-2222-3333-4444-555555555555", lines);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const first = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:dupseq",
      null,
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(first.exitCode).toBe(0);
  // The whole boundary group moves to the continuation: neither half shows
  // here, and the next pointer is inclusive of the group.
  expect(first.output).not.toContain("boundary parent message");
  expect(first.output).not.toContain("boundary sibling tool turn");
  expect(first.output).toContain("next fromSeq=200");
  const rest = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:dupseq",
      { kind: "range", fromSeq: 200, toSeq: null },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(rest.output).toContain("boundary parent message");
  expect(rest.output).toContain("boundary sibling tool turn");
  expect(rest.output).toContain("turn 250 quarry notes");
}, 60000);

test("an oversized single-seq group returns whole with no phantom continuation", async () => {
  // 201 rows all sharing seq 1: the group is larger than one page.
  const terminal = [header("giant", "/proj")];
  for (let at = 1; at <= 201; at += 1) {
    terminal.push(userMessage(1, NOW - DAY + at, `giant group row ${at}`));
  }
  writeSession("s", "77777777-2222-3333-4444-555555555555", terminal);
  // Same oversized group, but with a later seq outside an explicit range.
  const bounded = [header("giant-bounded", "/proj")];
  for (let at = 1; at <= 201; at += 1) {
    bounded.push(userMessage(1, NOW - DAY + at, `bounded group row ${at}`));
  }
  bounded.push(userMessage(2, NOW - DAY + 300, "later turn outside the range"));
  writeSession("s", "88888888-2222-3333-4444-555555555555", bounded);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const whole = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:giant",
      null,
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(whole.exitCode).toBe(0);
  expect(whole.output).toContain("giant group row 1");
  expect(whole.output).toContain("giant group row 201");
  // No rows remain after the group: no continuation pointer.
  expect(whole.output).not.toContain("next fromSeq");
  const capped = await run(
    recallSessionTurns(
      paths,
      sessions,
      "dsh:giant-bounded",
      { kind: "range", fromSeq: 1, toSeq: 1 },
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(capped.output).toContain("bounded group row 201");
  expect(capped.output).not.toContain("later turn outside the range");
  // The group ends exactly at toSeq: no continuation outside the range.
  expect(capped.output).not.toContain("next fromSeq");
}, 60000);

test("exact session-id query finds the session across projects", async () => {
  const targetId = "ses_target0123456789abcdef";
  writeSession("s", "aaaaaaaa-1111-2222-3333-444444444444", [
    header(targetId, "/projA"),
    userMessage(1, NOW - DAY, "atlas decision kept in the target session"),
  ]);
  writeSession("s", "bbbbbbbb-1111-2222-3333-444444444444", [
    header("mentioner1", "/projB"),
    userMessage(1, NOW - DAY, `triage note references ${targetId} for follow-up`),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  // Searching from the *other* project: before the fix the target is
  // out-of-scope and only the mentioner ranks; the exact-id path must lead.
  const result = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: [targetId],
        project: "projB",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      join(directory, "home"),
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.hits.length).toBeGreaterThan(0);
  expect(result.hits[0]?.record.sessionId).toBe(`dsh:${targetId}`);
}, 15_000);

test("recall resolves a bare session id to its prefixed rows", async () => {
  writeSession("s", "cccccccc-1111-2222-3333-444444444444", [
    header("ses_bare0123456789abcdef", "/proj"),
    userMessage(1, NOW - DAY, "bare recall target turn"),
  ]);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const result = await run(
    recallSessionTurns(
      paths,
      sessions,
      "ses_bare0123456789abcdef",
      null,
      NOW,
      join(directory, "home"),
      null,
      null,
    ),
  );
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("bare recall target turn");
}, 15_000);

test("index connections carry a busy timeout and busy errors are detected", async () => {
  const { isSqliteBusyError, openDatabase, RECALL_INDEX_BUSY_TIMEOUT_MS } = await import(
    "../src/commands/recall-cross/index.ts"
  );
  expect(RECALL_INDEX_BUSY_TIMEOUT_MS).toBeGreaterThan(0);
  const paths = recallIndexPaths(join(directory, "home"));
  await run(syncDshIndex(paths, sessions, NOW));
  const db = await openDatabase(paths.sqlite);
  try {
    const row = db.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>;
    const values = Object.values(row ?? {});
    expect(values.some(value => value === RECALL_INDEX_BUSY_TIMEOUT_MS)).toBe(true);
  } finally {
    db.close();
  }
  expect(isSqliteBusyError(new Error("database is locked"))).toBe(true);
  expect(isSqliteBusyError({ code: "SQLITE_BUSY" })).toBe(true);
  expect(isSqliteBusyError(new Error("no such table: turns"))).toBe(false);
  expect(isSqliteBusyError(null)).toBe(false);
}, 15_000);

test("query is read-only: skips unindexed sessions, leaves db bytes/mode untouched, hints index", async () => {
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("indexed1", "/proj"),
    userMessage(1, NOW - DAY, "already indexed falcon topic"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));
  chmodSync(paths.sqlite, 0o640);
  const beforeBytes = readFileSync(paths.sqlite);
  const beforeMtime = statSync(paths.sqlite).mtimeMs;

  writeSession("s", "99999999-2222-3333-4444-555555555555", [
    header("fresh999", "/proj"),
    userMessage(1, NOW - DAY, "brandnewunicorn session topic"),
  ]);
  const search = await run(
    queryRecall(
      paths,
      sessions,
      {
        keywords: ["brandnewunicorn"],
        project: "proj",
        peers: [],
        now: NOW,
        redactPolicy: null,
      },
      home,
    ),
  );
  expect(search.output).toBe("No matching turns.");

  const pulled = await run(
    recallSessionTurns(paths, sessions, "dsh:fresh999", null, NOW, home, null, null),
  );
  expect(pulled.output).toBe("not-found");

  expect(statSync(paths.sqlite).mode & 0o777).toBe(0o640);
  expect(statSync(paths.sqlite).mtimeMs).toBe(beforeMtime);
  expect(readFileSync(paths.sqlite).equals(beforeBytes)).toBe(true);

  const indexed = await run(
    queryRecall(
      paths,
      sessions,
      { keywords: ["falcon"], project: "proj", peers: [], now: NOW, redactPolicy: null },
      home,
    ),
  );
  expect(indexed.output).toContain("already indexed falcon topic");
}, 15_000);

test("openReadonlyDatabase rejects writes and query reads during an open write transaction", async () => {
  const { openDatabase, openReadonlyDatabase } = await import(
    "../src/commands/recall-cross/store.ts"
  );
  writeSession("s", "11111111-2222-3333-4444-555555555555", [
    header("walread", "/proj"),
    userMessage(1, NOW - DAY, "committed snapshot readable under writer lock"),
  ]);
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  await run(syncDshIndex(paths, sessions, NOW));

  const reader = await openReadonlyDatabase(paths.sqlite);
  try {
    expect(() => reader.exec("CREATE TABLE forbidden_write(x)")).toThrow();
    expect(() =>
      reader
        .prepare("INSERT INTO turns (harness, session_id) VALUES (?, ?)")
        .run("dsh", "dsh:nope"),
    ).toThrow();
  } finally {
    reader.close();
  }

  const writer = await openDatabase(paths.sqlite);
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer
      .prepare("INSERT INTO files (path, hash, indexed_at) VALUES (?, ?, ?)")
      .run("uncommitted-probe", "x", NOW);
    const found = await run(
      queryRecall(
        paths,
        sessions,
        { keywords: ["snapshot"], project: "proj", peers: [], now: NOW, redactPolicy: null },
        home,
      ),
    );
    expect(found.exitCode).toBe(0);
    expect(found.output).toContain("committed snapshot readable under writer lock");
    const pulled = await run(
      recallSessionTurns(paths, sessions, "dsh:walread", null, NOW, home, null, null),
    );
    expect(pulled.output).toContain("committed snapshot readable under writer lock");
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
}, 15_000);

test("query and recall treat a zero-byte schema-less index file as cold instead of throwing", async () => {
  const home = join(directory, "home");
  const paths = recallIndexPaths(home);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.sqlite, "");

  const search = await run(
    queryRecall(
      paths,
      sessions,
      { keywords: ["anything"], project: "proj", peers: [], now: NOW, redactPolicy: null },
      home,
    ),
  );
  expect(search.exitCode).toBe(0);
  expect(search.output).toContain("background");
  expect(search.output).not.toContain("recall-cross");

  const pulled = await run(
    recallSessionTurns(paths, sessions, "dsh:abc", null, NOW, home, null, null),
  );
  expect(pulled.exitCode).toBe(0);
  expect(pulled.output).toContain("background");
  expect(pulled.output).not.toContain("recall-cross");
}, 15_000);
