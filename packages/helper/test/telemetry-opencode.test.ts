import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { isCacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { countRequestMessagesTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  harvestOpenCodeSessions,
  OPENCODE_MESSAGES_SQL,
  OPENCODE_PARTS_SQL,
  OPENCODE_SESSION_IDS_SQL,
} from "../src/commands/telemetry/opencode.ts";

const SOURCE_SCHEMA = `
CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL);
CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
CREATE INDEX session_message_time_created_idx ON session_message(time_created);
CREATE INDEX session_message_session_type_seq_idx ON session_message(session_id,type,seq);
CREATE TABLE session_part(message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(message_id, ordinal));
CREATE INDEX session_part_session_message_idx ON session_part(session_id,message_id,ordinal);
`;

const services = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-oc-harvest-"));
}, 30_000);

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
}, 30_000);

function openFreshDb(path: string, withSchema = true): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (withSchema) db.exec(SOURCE_SCHEMA);
  return db;
}

function addSession(db: DatabaseSync, sessionId: string) {
  db.prepare("INSERT OR IGNORE INTO session_v2 (id, directory, title) VALUES (?, ?, ?)").run(
    sessionId,
    "/tmp/project",
    "fixture session",
  );
}

function insertMessage(
  db: DatabaseSync,
  sessionId: string,
  id: string,
  type: string,
  seq: number,
  timeCreated: number,
  data: Record<string, unknown> | string,
) {
  db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    sessionId,
    type,
    seq,
    timeCreated,
    timeCreated,
    typeof data === "string" ? data : JSON.stringify(data),
  );
}

function insertPart(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  ordinal: number,
  type: string,
  data: Record<string, unknown>,
) {
  db.prepare(
    "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(messageId, sessionId, ordinal, type, null, 1000, 1000, JSON.stringify(data));
}

function runHarvest(root: string) {
  return Effect.runPromise(harvestOpenCodeSessions(root).pipe(Effect.provide(services)));
}

function seedBasicSession(db: DatabaseSync, sessionId = "ses_basic") {
  addSession(db, sessionId);
  insertMessage(db, sessionId, `${sessionId}_s0`, "system", 0, 100, {
    text: "System instruction notice v1",
    metadata: { notice: "instructions" },
    time: { created: 100 },
  });
  insertMessage(db, sessionId, `${sessionId}_u1`, "user", 1, 200, {
    text: "Explain caching behavior in detail.",
    time: { created: 200 },
  });
  insertMessage(db, sessionId, `${sessionId}_a1`, "assistant", 2, 1000, {
    model: { id: "k3", providerID: "kimi" },
    content: [
      { type: "text", text: "Here is a first answer." },
      {
        type: "tool",
        id: "call-1",
        name: "read",
        state: {
          status: "completed",
          input: { path: "a.ts" },
          content: [{ type: "text", text: "file body" }],
        },
      },
    ],
    cost: 0,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 800, write: 0 } },
    time: { created: 1000, completed: 3000 },
  });
  insertMessage(db, sessionId, `${sessionId}_a2`, "assistant", 3, 3500, {
    model: { id: "k3", providerID: "kimi" },
    content: [{ type: "text", text: "Partial draft text still in history" }],
    time: { created: 3500, completed: 3600 },
  });
  insertMessage(db, sessionId, `${sessionId}_u2`, "user", 4, 4000, {
    text: "Follow-up question for step two",
    time: { created: 4000 },
  });
  insertMessage(db, sessionId, `${sessionId}_a3`, "assistant", 5, 5000, {
    model: { id: "k3", providerID: "kimi" },
    content: [
      {
        type: "reasoning",
        text: "Thinking about cache",
        native: { reasoningEncryptedContent: "ENCRYPTED_BLOB_SHOULD_NOT_BE_TOKENIZED_OR_SIGNED" },
      },
      { type: "text", text: "Second answer." },
    ],
    cost: 0.0125,
    tokens: { input: 50, output: 10, reasoning: 4, cache: { read: 900, write: 20 } },
    time: { created: 5000, completed: 7000 },
  });
}

test("harvests v2 session_message steps with cost 0 vs nonzero, cache null/zero, and pre-response prefix", async () => {
  const root = join(directory, "data");
  const db = openFreshDb(join(root, "opencode.db"));
  db.exec("BEGIN");
  seedBasicSession(db, "ses_basic");
  db.exec("COMMIT");
  db.close();

  const summary = await runHarvest(root);
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.duplicateSessionsSkipped).toBe(0);
  expect(summary.stepsSkipped).toBe(1);
  expect(summary.corruptLines).toBe(0);
  expect(summary.receipts).toHaveLength(2);

  const first = summary.receipts[0];
  const second = summary.receipts[1];
  if (first === undefined || second === undefined) throw new Error("expected two receipts");

  expect(first).toMatchObject({
    kind: "cache-step",
    harness: "opencode",
    source: "history",
    sessionId: "ses_basic",
    seq: 2,
    endedAtMs: 3000,
    at: new Date(3000).toISOString(),
    modelKey: "kimi/k3",
    input: 100,
    cacheRead: 800,
    cacheWrite: 0,
    costUsd: 0,
    cacheTtlMs: null,
    sameModel: false,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 0,
    msSincePrevStep: null,
  });
  expect(first.prefixTotalTokensEst).toBeGreaterThan(0);

  expect(second).toMatchObject({
    seq: 5,
    endedAtMs: 7000,
    modelKey: "kimi/k3",
    input: 50,
    cacheRead: 900,
    cacheWrite: 20,
    costUsd: 0.0125,
    sameModel: true,
    systemChanged: false,
    toolsChanged: null,
    msSincePrevStep: 4000,
    prefixCommonTokensEst: first.prefixTotalTokensEst,
  });
  expect(second.prefixTotalTokensEst).toBeGreaterThan(first.prefixTotalTokensEst);

  for (const receipt of summary.receipts) {
    expect(isCacheStepReceipt(receipt)).toBe(true);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("Explain caching");
    expect(serialized).not.toContain("file body");
    expect(serialized).not.toContain("ENCRYPTED_BLOB");
    expect(serialized).not.toContain(root);
  }

  const again = await runHarvest(root);
  expect(again.receipts).toEqual(summary.receipts);
}, 30_000);

test("merges session_part rows only when assistant data.content is empty and respects ordinal", async () => {
  const root = join(directory, "data");
  const db = openFreshDb(join(root, "opencode.db"));
  db.exec("BEGIN");
  addSession(db, "ses_parts");
  insertMessage(db, "ses_parts", "u1", "user", 1, 100, { text: "Start.", time: { created: 100 } });
  insertMessage(db, "ses_parts", "p1", "assistant", 2, 200, {
    model: { id: "m", providerID: "p" },
    content: [],
    cost: 0,
    tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } },
    time: { created: 200, completed: 500 },
  });
  // Insert out of ordinal order: ordinal 1 tool, ordinal 0 reasoning
  insertPart(db, "ses_parts", "p1", 1, "tool", {
    type: "tool",
    id: "t-call",
    name: "grep",
    state: {
      status: "completed",
      input: { pattern: "needle" },
      content: [{ type: "text", text: "matched line in file" }],
    },
  });
  insertPart(db, "ses_parts", "p1", 0, "reasoning", { type: "reasoning", text: "Plan tool call" });
  // A message with non-empty content ignores any session_part rows for that message id
  insertMessage(db, "ses_parts", "e1", "assistant", 3, 600, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Embedded content wins" }],
    cost: 0,
    tokens: { input: 12, output: 4, cache: { read: 0, write: 0 } },
    time: { created: 600, completed: 900 },
  });
  insertPart(db, "ses_parts", "e1", 0, "text", {
    type: "text",
    text: "Stray duplicate part must be ignored",
  });
  insertMessage(db, "ses_parts", "u2", "user", 4, 1000, {
    text: "Next question",
    time: { created: 1000 },
  });
  insertPart(db, "ses_parts", "u2", 0, "text", {
    type: "text",
    text: "User session_part row ignored",
  });
  insertMessage(db, "ses_parts", "a2", "assistant", 5, 2000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Answer two" }],
    cost: 0,
    tokens: { input: 15, output: 4, cache: { read: 50, write: 0 } },
    time: { created: 2000, completed: 2500 },
  });
  db.exec("COMMIT");
  db.close();

  const summary = await runHarvest(root);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(3);

  // Expected outbound parts of the last step reconstructed independently:
  const expectedTokens =
    countRequestMessagesTokens([{ role: "user", content: [{ type: "text", text: "Start." }] }])
    + countRequestMessagesTokens([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Plan tool call" },
          { type: "tool-call", id: "t-call", name: "grep", input: { pattern: "needle" } },
          {
            type: "tool-result",
            id: "t-call",
            name: "grep",
            result: { type: "text", value: "matched line in file" },
          },
        ],
      },
    ])
    + countRequestMessagesTokens([
      { role: "assistant", content: [{ type: "text", text: "Embedded content wins" }] },
    ])
    + countRequestMessagesTokens([
      { role: "user", content: [{ type: "text", text: "Next question" }] },
    ]);

  const last = summary.receipts[2];
  expect(last?.prefixTotalTokensEst).toBe(expectedTokens);
}, 30_000);

test("compaction completed rows reset pre-compaction history and system rows update systemChanged", async () => {
  const root = join(directory, "data");
  const db = openFreshDb(join(root, "opencode.db"));
  db.exec("BEGIN");
  addSession(db, "ses_comp");
  insertMessage(db, "ses_comp", "s1", "system", 0, 10, {
    text: "Head system text",
    time: { created: 10 },
  });
  insertMessage(db, "ses_comp", "u1", "user", 1, 100, {
    text: "Very early question that will be compacted away",
    time: { created: 100 },
  });
  insertMessage(db, "ses_comp", "a1", "assistant", 2, 1000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Early answer" }],
    tokens: { input: 20, output: 5, cache: { read: 100, write: 0 } },
    time: { created: 1000, completed: 1500 },
  });
  insertMessage(db, "ses_comp", "c_running", "compaction", 3, 1600, {
    status: "running",
    time: { created: 1600 },
  });
  insertMessage(db, "ses_comp", "c_done", "compaction", 4, 2000, {
    status: "completed",
    reason: "auto",
    summary: "Summary replacing early turns.",
    recent: "",
    time: { created: 2000 },
  });
  insertMessage(db, "ses_comp", "u2", "user", 5, 2100, {
    text: "Question after compaction",
    time: { created: 2100 },
  });
  insertMessage(db, "ses_comp", "a2", "assistant", 6, 3000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Post-compact answer" }],
    tokens: { input: 30, output: 6, cache: { read: 10, write: 0 } },
    time: { created: 3000, completed: 3500 },
  });
  insertMessage(db, "ses_comp", "s2", "system", 7, 4000, {
    text: "Replaced system notice",
    time: { created: 4000 },
  });
  insertMessage(db, "ses_comp", "a3", "assistant", 8, 5000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "After system change" }],
    tokens: { input: 35, output: 6, cache: { read: null, write: 0 } },
    time: { created: 5000, completed: 5500 },
  });
  db.exec("COMMIT");
  db.close();

  const summary = await runHarvest(root);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(3);
  const first = summary.receipts[0];
  const second = summary.receipts[1];
  const third = summary.receipts[2];
  if (!first || !second || !third) throw new Error("expected three receipts");

  const headSystemTokens = countRequestMessagesTokens([
    { role: "system", content: [{ type: "text", text: "Head system text" }] },
  ]);
  expect(second.systemChanged).toBe(false);
  expect(second.prefixCommonTokensEst).toBe(headSystemTokens);
  expect(second.prefixCommonTokensEst).toBeLessThan(first.prefixTotalTokensEst);
  // Non-completed compaction at seq 3 was ignored, then compaction at seq 4 replaced turns

  expect(third.systemChanged).toBe(true);
  expect(third.prefixCommonTokensEst).toBe(0);
  expect(third.cacheRead).toBeNull();
}, 30_000);

test("handles missing cache/cost fields as null, time fallbacks, and out-of-range timestamps as stepsSkipped", async () => {
  const root = join(directory, "data");
  const db = openFreshDb(join(root, "opencode.db"));
  db.exec("BEGIN");
  addSession(db, "ses_ts");
  insertMessage(db, "ses_ts", "a1", "assistant", 1, 1234, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "No cache field and no cost" }],
    tokens: { input: 9, output: 2 },
    time: { created: 1200 },
  });
  insertMessage(db, "ses_ts", "a_bad", "assistant", 2, 1400, {
    model: { id: "m", providerID: "p" },
    content: [],
    tokens: { input: 9, output: 2 },
    time: { completed: -1e16, created: 1300 },
  });
  insertMessage(db, "ses_ts", "a2", "assistant", 3, 9000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Second valid" }],
    tokens: { input: 11, output: 3, cache: { read: 12, write: 1 } },
    time: { created: 8000 },
  });
  insertMessage(db, "ses_ts", "badjson", "user", 4, 9100, "{not-json");
  insertMessage(db, "ses_ts", "a3", "assistant", 5, 10000, {
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text: "Third valid" }],
    tokens: { input: 12, output: 3, cache: { read: 13, write: 1 } },
    time: { created: 9500, completed: 9800 },
  });
  db.exec("COMMIT");
  db.close();

  const summary = await runHarvest(root);
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.stepsSkipped).toBe(1);
  expect(summary.corruptLines).toBe(1);
  expect(summary.receipts).toHaveLength(3);

  const first = summary.receipts[0];
  const second = summary.receipts[1];
  if (!first || !second) throw new Error("expected receipts");
  expect(first.endedAtMs).toBe(1200);
  expect(first.cacheRead).toBeNull();
  expect(first.cacheWrite).toBeNull();
  expect(first.costUsd).toBeNull();
  expect(first.toolsChanged).toBe(false);
  expect(second.endedAtMs).toBe(8000);
  expect(second.msSincePrevStep).toBe(6800);
}, 30_000);

test("deduplicates session ids across opencode.db and opencode-local.db preferring opencode.db", async () => {
  const root = join(directory, "data");
  const mainDb = openFreshDb(join(root, "opencode.db"));
  mainDb.exec("BEGIN");
  addSession(mainDb, "ses_shared");
  insertMessage(mainDb, "ses_shared", "s1", "assistant", 1, 1000, {
    model: { id: "main-model", providerID: "p" },
    content: [{ type: "text", text: "From main db" }],
    tokens: { input: 10, output: 2 },
    time: { created: 1000, completed: 1100 },
  });
  mainDb.exec("COMMIT");
  mainDb.close();

  const localDb = openFreshDb(join(root, "opencode-local.db"));
  localDb.exec("BEGIN");
  addSession(localDb, "ses_shared");
  insertMessage(localDb, "ses_shared", "l1", "assistant", 1, 5000, {
    model: { id: "local-model", providerID: "p" },
    content: [{ type: "text", text: "From local db" }],
    tokens: { input: 99, output: 2 },
    time: { created: 5000, completed: 5100 },
  });
  addSession(localDb, "ses_local_only");
  insertMessage(localDb, "ses_local_only", "l2", "assistant", 1, 6000, {
    model: { id: "local-only", providerID: "p" },
    content: [{ type: "text", text: "Only local" }],
    tokens: { input: 7, output: 1 },
    time: { created: 6000, completed: 6100 },
  });
  localDb.exec("COMMIT");
  localDb.close();

  const summary = await runHarvest(root);
  expect(summary.filesRead).toBe(2);
  expect(summary.duplicateSessionsSkipped).toBe(1);
  expect(summary.receipts).toHaveLength(2);
  const models = summary.receipts.map(receipt => receipt.modelKey).sort();
  expect(models).toEqual(["p/local-only", "p/main-model"]);
}, 30_000);

test("reports missing-table and unreadable db files as skipped and never modifies WAL database bytes", async () => {
  const root = join(directory, "data");
  mkdirSync(root, { recursive: true });
  const noTable = openFreshDb(join(root, "opencode-local.db"), false);
  noTable.exec("CREATE TABLE unrelated(id TEXT)");
  noTable.close();

  // Put unreadable/missing-table file in isolated root first, and valid opencode.db in another sub-check
  const skipRoot = join(directory, "skip-root");
  const badDb = openFreshDb(join(skipRoot, "opencode.db"), false);
  badDb.exec("CREATE TABLE unrelated(id TEXT)");
  badDb.close();
  writeFileSync(
    join(skipRoot, "opencode-local.db"),
    "this is not a sqlite database at all, just text bytes",
  );

  const skipSummary = await runHarvest(skipRoot);
  expect(skipSummary.filesRead).toBe(0);
  expect(skipSummary.receipts).toEqual([]);
  const reasons = skipSummary.filesSkipped
    .map(skip => `${skip.file.split("/").pop()}:${skip.reason}`)
    .sort();
  expect(reasons).toEqual(["opencode-local.db:unreadable", "opencode.db:missing-table"]);

  // Read-only proof on a WAL-mode database: no new -wal/-shm files, bytes unchanged
  const walRoot = join(directory, "ro-root");
  const walDb = openFreshDb(join(walRoot, "opencode.db"));
  walDb.exec("PRAGMA journal_mode=WAL");
  seedBasicSession(walDb, "ses_ro");
  walDb.close();
  const beforeFiles = readdirSync(walRoot).sort();
  const beforeHash = createHash("sha256")
    .update(readFileSync(join(walRoot, "opencode.db")))
    .digest("hex");
  const beforeMtime = statSync(join(walRoot, "opencode.db")).mtimeMs;

  const walSummary = await runHarvest(walRoot);
  expect(walSummary.filesRead).toBe(1);
  expect(walSummary.receipts.length).toBeGreaterThan(0);
  const afterFiles = readdirSync(walRoot).sort();
  for (const name of afterFiles) {
    expect(["opencode.db", "opencode.db-shm", "opencode.db-wal"]).toContain(name);
  }
  for (const name of beforeFiles) {
    expect(afterFiles).toContain(name);
  }
  expect(
    createHash("sha256")
      .update(readFileSync(join(walRoot, "opencode.db")))
      .digest("hex"),
  ).toBe(beforeHash);
  expect(statSync(join(walRoot, "opencode.db")).mtimeMs).toBe(beforeMtime);
  if (existsSync(join(walRoot, "opencode.db-wal"))) {
    expect(statSync(join(walRoot, "opencode.db-wal")).size).toBe(0);
  }
}, 30_000);

test("missing root returns empty summary and file root fails with PathKindError", async () => {
  const missing = await runHarvest(join(directory, "does-not-exist"));
  expect(missing.filesRead).toBe(0);
  expect(missing.receipts).toEqual([]);

  const filePath = join(directory, "plain-file");
  writeFileSync(filePath, "x");
  const program = harvestOpenCodeSessions(filePath).pipe(Effect.provide(services), Effect.result);
  const result = await Effect.runPromise(program);
  expect(result._tag).toBe("Failure");
}, 30_000);

test("queries are index-backed (EXPLAIN QUERY PLAN pins SEARCH and covering-index-only enumeration)", () => {
  const dbPath = join(directory, "plan.db");
  const db = openFreshDb(dbPath);
  const explain = (sql: string, ...params: string[]) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map(row => String((row as Record<string, unknown>).detail))
      .join(" | ");

  const messagePlan = explain(OPENCODE_MESSAGES_SQL, "ses_x");
  expect(messagePlan).toMatch(/SEARCH session_message USING INDEX session_message_session_seq_idx/);
  expect(messagePlan).not.toContain("TEMP B-TREE");

  const partPlan = explain(OPENCODE_PARTS_SQL, "ses_x");
  expect(partPlan).toMatch(/SEARCH session_part USING INDEX session_part_session_message_idx/);
  expect(partPlan).not.toContain("TEMP B-TREE");

  const idPlan = explain(OPENCODE_SESSION_IDS_SQL);
  expect(idPlan).toMatch(/COVERING INDEX/);
  expect(idPlan).not.toContain("TEMP B-TREE");
  db.close();
}, 30_000);

test("reports sqlite-unavailable when node:sqlite dynamic import rejects instead of Die defect", async () => {
  const root = join(directory, "sqlite-unavailable");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "opencode.db"), "placeholder");

  vi.resetModules();
  vi.doMock("node:sqlite", () => {
    throw new Error("simulated unavailable node:sqlite module");
  });
  try {
    const mod = await import("../src/commands/telemetry/opencode.ts");
    const summary = await Effect.runPromise(
      mod.harvestOpenCodeSessions(root).pipe(Effect.provide(services)),
    );
    expect(summary.filesRead).toBe(0);
    expect(summary.receipts).toEqual([]);
    expect(summary.filesSkipped).toEqual([
      { file: join(root, "opencode.db"), reason: "sqlite-unavailable" },
    ]);
  } finally {
    vi.doUnmock("node:sqlite");
    vi.resetModules();
  }
}, 30_000);

test("omits native encrypted reasoning blobs from token counts and canonical signatures", async () => {
  const seeds = [
    { name: "run-a", nativeValue: "AAA_FIRST_ENCRYPTED_BLOB" },
    { name: "run-b", nativeValue: "BBB_DIFFERENT_ENCRYPTED_BLOB_".repeat(200) },
    { name: "run-c", nativeValue: undefined },
  ];
  const results = [];
  for (const seed of seeds) {
    const root = join(directory, `native-${seed.name}`);
    const db = openFreshDb(join(root, "opencode.db"));
    const reasoning: Record<string, unknown> = {
      type: "reasoning",
      text: "Visible reasoning text",
    };
    if (seed.nativeValue !== undefined) {
      reasoning.native = { reasoningEncryptedContent: seed.nativeValue };
    }
    db.exec("BEGIN");
    addSession(db, "ses_native");
    insertMessage(db, "ses_native", "u1", "user", 1, 100, {
      text: "Question before reasoning",
      time: { created: 100 },
    });
    insertMessage(db, "ses_native", "a1", "assistant", 2, 1000, {
      model: { id: "m", providerID: "p" },
      content: [reasoning, { type: "text", text: "Answer one" }],
      tokens: { input: 20, output: 5, cache: { read: 10, write: 0 } },
      time: { created: 1000, completed: 1500 },
    });
    insertMessage(db, "ses_native", "a2", "assistant", 3, 2000, {
      model: { id: "m", providerID: "p" },
      content: [{ type: "text", text: "Answer two" }],
      tokens: { input: 25, output: 5, cache: { read: 10, write: 0 } },
      time: { created: 2000, completed: 2500 },
    });
    db.exec("COMMIT");
    db.close();
    results.push(await runHarvest(root));
  }
  const firstRun = results[0];
  expect(firstRun?.receipts).toHaveLength(2);
  expect(results[1]?.receipts).toEqual(firstRun?.receipts);
  expect(results[2]?.receipts).toEqual(firstRun?.receipts);
}, 30_000);

test("groupSessionParts sorts by ordinal and normalizeOpenCodeParts preserves exact part order", async () => {
  const mod = await import("../src/commands/telemetry/opencode.ts");
  const groupSessionParts = (mod as Record<string, unknown>).groupSessionParts as
    | ((partRows: readonly unknown[]) => {
        readonly partsByMessageId: ReadonlyMap<string, readonly Record<string, unknown>[]>;
        readonly corruptRows: number;
      })
    | undefined;
  expect(typeof groupSessionParts).toBe("function");
  if (typeof groupSessionParts !== "function") return;

  const partRows = [
    { message_id: "p1", ordinal: 2, data: JSON.stringify({ type: "text", text: "Last text" }) },
    {
      message_id: "p1",
      ordinal: 1,
      data: JSON.stringify({
        type: "tool",
        id: "tc",
        name: "read",
        state: { status: "completed", input: { a: 1 }, content: [{ type: "text", text: "out" }] },
      }),
    },
    {
      message_id: "p1",
      ordinal: 0,
      data: JSON.stringify({ type: "reasoning", text: "First think" }),
    },
  ];
  const grouped = groupSessionParts(partRows);
  expect(grouped.corruptRows).toBe(0);
  expect(grouped.partsByMessageId.get("p1")?.map(item => item.type)).toEqual([
    "reasoning",
    "tool",
    "text",
  ]);
  expect(mod.normalizeOpenCodeParts(grouped.partsByMessageId.get("p1") ?? [])).toEqual([
    { type: "reasoning", text: "First think" },
    { type: "tool-call", id: "tc", name: "read", input: { a: 1 } },
    { type: "tool-result", id: "tc", name: "read", result: { type: "text", value: "out" } },
    { type: "text", text: "Last text" },
  ]);
}, 30_000);
