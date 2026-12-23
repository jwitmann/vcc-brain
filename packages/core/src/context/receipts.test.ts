import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import {
  appendReceipt,
  type CacheStepReceipt,
  type ContextReceipt,
  isCacheStepReceipt,
  readReceipts,
} from "./receipts.ts";

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
  };
});

const ROOT = "/state/context-log";
const SESSION = "ses_test";

const TRIM: ContextReceipt = {
  kind: "trim",
  trigger: "ratio",
  at: "2026-10-04T12:00:00Z",
  tokens: 241000,
  removed: 98000,
  omissions: 41,
};

const COMPACT: ContextReceipt = {
  kind: "compact",
  trigger: "task-complete",
  at: "2026-10-04T12:30:00Z",
  summarized: 188000,
  engine: "vcc",
  summaryTokens: 42000,
};

const REFUSAL: ContextReceipt = {
  kind: "refusal",
  at: "2026-10-04T13:00:00Z",
  reason: "brain-unavailable",
};

const REFRESH: ContextReceipt = {
  kind: "refresh",
  reason: "brain-changed",
  at: "2026-10-04T14:00:00Z",
};

const PRUNE = {
  kind: "prune",
  trigger: "threshold",
  at: "2026-12-23T15:00:00Z",
  tokens: 120000,
  removed: 50000,
  pruned: 3,
  charsRemoved: 180000,
} as const;

const BRAIN_REMINDER: ContextReceipt = {
  kind: "brain-reminder",
  at: "2026-10-04T14:30:00Z",
  threshold: 25,
  completedSinceBaseline: 25,
};

beforeEach(() => {
  vol.reset();
});

test("appends one JSON line per receipt", async () => {
  const first = await appendReceipt(ROOT, SESSION, TRIM);
  const second = await appendReceipt(ROOT, SESSION, COMPACT);
  const third = await appendReceipt(ROOT, SESSION, REFUSAL);

  expect(first.ok && second.ok && third.ok).toBe(true);

  const lines = fs.readFileSync(`${ROOT}/${SESSION}.log`, "utf8").toString().trim().split("\n");
  expect(lines).toHaveLength(3);
  expect(JSON.parse(lines[0] ?? "")).toEqual(TRIM);
  expect(JSON.parse(lines[1] ?? "")).toEqual(COMPACT);
  expect(JSON.parse(lines[2] ?? "")).toEqual(REFUSAL);
});

test("round-trips refresh receipts", async () => {
  const written = await appendReceipt(ROOT, SESSION, REFRESH);
  expect(written.ok).toBe(true);

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([REFRESH]);
});

test("round-trips brain-reminder receipts", async () => {
  const written = await appendReceipt(ROOT, SESSION, BRAIN_REMINDER);
  expect(written.ok).toBe(true);

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([BRAIN_REMINDER]);
});

test("reads receipts back in order", async () => {
  await appendReceipt(ROOT, SESSION, TRIM);
  await appendReceipt(ROOT, SESSION, COMPACT);

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([TRIM, COMPACT]);
});

test("missing log reads as empty", async () => {
  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([]);
});

test("sessions are isolated by log file", async () => {
  await appendReceipt(ROOT, SESSION, TRIM);

  const other = await readReceipts(ROOT, "ses_other");
  expect(other.ok && other.value).toEqual([]);
});

test("skips malformed lines when reading", async () => {
  await appendReceipt(ROOT, SESSION, TRIM);
  fs.appendFileSync(`${ROOT}/${SESSION}.log`, 'not-json\n{"kind": "mystery"}\n');

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([TRIM]);
});

test("round-trips prune receipts", async () => {
  const written = await appendReceipt(ROOT, SESSION, PRUNE);
  expect(written.ok).toBe(true);

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([PRUNE]);
});

test("skips malformed prune receipt lines missing accounting fields", async () => {
  const written = await appendReceipt(ROOT, SESSION, PRUNE);
  expect(written.ok).toBe(true);
  const missingChars = { ...PRUNE, charsRemoved: undefined };
  const missingPruned = { ...PRUNE, pruned: undefined };
  fs.appendFileSync(
    `${ROOT}/${SESSION}.log`,
    `${JSON.stringify(missingChars)}\n${JSON.stringify(missingPruned)}\n`,
  );

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([PRUNE]);
});

test("rejects path traversal session IDs", async () => {
  const result = await appendReceipt(ROOT, "../escape", TRIM);
  expect(result.ok).toBe(false);
});

const CACHE_STEP: CacheStepReceipt = {
  kind: "cache-step",
  harness: "dsh",
  source: "history",
  sessionId: "ses_cache_step",
  seq: 42,
  at: "2026-12-23T15:10:00.000Z",
  endedAtMs: 1_796_000_000_000,
  modelKey: "deepseek/deepseek-chat",
  input: 1200,
  cacheRead: 48_000,
  cacheWrite: null,
  costUsd: null,
  sameModel: true,
  systemChanged: false,
  toolsChanged: false,
  prefixCommonTokensEst: 47_000,
  prefixTotalTokensEst: 50_000,
  msSincePrevStep: 4_200,
  cacheTtlMs: null,
};

const CACHE_STEP_NULLABLE: CacheStepReceipt = {
  ...CACHE_STEP,
  seq: null,
  modelKey: null,
  cacheRead: null,
  cacheWrite: null,
  sameModel: false,
  toolsChanged: null,
  prefixCommonTokensEst: 0,
  msSincePrevStep: null,
};

test("round-trips cache-step receipts with explicit null fields alongside other receipts", async () => {
  await appendReceipt(ROOT, SESSION, TRIM);
  await appendReceipt(ROOT, SESSION, CACHE_STEP);
  await appendReceipt(ROOT, SESSION, CACHE_STEP_NULLABLE);

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([TRIM, CACHE_STEP, CACHE_STEP_NULLABLE]);
  expect(isCacheStepReceipt(CACHE_STEP)).toBe(true);
  expect(Object.keys(CACHE_STEP).sort()).toEqual([
    "at",
    "cacheRead",
    "cacheTtlMs",
    "cacheWrite",
    "costUsd",
    "endedAtMs",
    "harness",
    "input",
    "kind",
    "modelKey",
    "msSincePrevStep",
    "prefixCommonTokensEst",
    "prefixTotalTokensEst",
    "sameModel",
    "seq",
    "sessionId",
    "source",
    "systemChanged",
    "toolsChanged",
  ]);
});

test("rejects malformed cache-step lines while keeping valid neighbors", async () => {
  await appendReceipt(ROOT, SESSION, CACHE_STEP);
  const { cacheRead: _omitted, ...missingCacheRead } = CACHE_STEP;
  void _omitted;
  const badLines: Record<string, unknown>[] = [
    missingCacheRead,
    { ...CACHE_STEP, cacheRead: -1 },
    { ...CACHE_STEP, cacheWrite: "0" },
    { ...CACHE_STEP, costUsd: "free" },
    { ...CACHE_STEP, harness: "other" },
    { ...CACHE_STEP, source: "replay" },
    { ...CACHE_STEP, sessionId: "" },
    { ...CACHE_STEP, seq: -3 },
    { ...CACHE_STEP, seq: 1.5 },
    { ...CACHE_STEP, toolsChanged: "no" },
    { ...CACHE_STEP, msSincePrevStep: "10" },
    { ...CACHE_STEP, prefixCommonTokensEst: -1 },
    { ...CACHE_STEP, prefixTotalTokensEst: Number.POSITIVE_INFINITY },
  ];
  fs.appendFileSync(
    `${ROOT}/${SESSION}.log`,
    `${badLines.map(line => JSON.stringify(line)).join("\n")}\n${JSON.stringify(CACHE_STEP_NULLABLE)}\n`,
  );

  const result = await readReceipts(ROOT, SESSION);
  expect(result.ok && result.value).toEqual([CACHE_STEP, CACHE_STEP_NULLABLE]);
  expect(isCacheStepReceipt(null)).toBe(false);
  expect(isCacheStepReceipt([])).toBe(false);
  expect(isCacheStepReceipt("cache-step")).toBe(false);
  expect(isCacheStepReceipt({})).toBe(false);
});
