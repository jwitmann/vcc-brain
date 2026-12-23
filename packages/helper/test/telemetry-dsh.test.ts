import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { isCacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { countRequestMessagesTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import { Effect, Layer } from "effect";
import { afterEach, expect, test } from "vitest";

import { harvestDshFile, harvestDshSessions } from "../src/commands/telemetry/dsh.ts";

const LOG_NAME = "session.v4.jsonl.zstd";
const services = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vcc-brain-dsh-harvest-"));
  dirs.push(dir);
  return dir;
}

function headerLine(sessionId: string, version = 4): string {
  return JSON.stringify({
    type: "session",
    version,
    id: sessionId,
    createdAt: 100,
    cwd: "/tmp/dsh-harvest-project",
  });
}

function headerEvent(seq: number, tools: unknown = null): Record<string, unknown> {
  const header: Record<string, unknown> = {
    config: { provider: "deepseek", model: "deepseek-chat" },
  };
  if (tools !== null) header.tools = tools;
  return { type: "request/header", seq, time: 100 + seq, data: { header, reason: "initial" } };
}

const TOOLS = [
  { name: "read", description: "Read a file from disk", parameters: { type: "object" } },
];

function sysEvent(
  seq: number,
  text: string,
  surfaceOp: unknown = "append",
): Record<string, unknown> {
  return {
    type: "system/message",
    seq,
    time: 100 + seq,
    surfaceOp,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `sys-${seq}`,
        role: "system",
        content: [{ type: "text", text }],
        source: { kind: "system-prompt" },
      },
    },
  };
}

function userEvent(
  seq: number,
  text: string,
  surfaceOp: unknown = "append",
): Record<string, unknown> {
  return {
    type: "user/message",
    seq,
    time: 100 + seq,
    surfaceOp,
    data: {
      id: `u-${seq}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    },
  };
}

function assistantEvent(
  seq: number,
  turn: number,
  step: number,
  text: string,
  time: number,
  usage: Record<string, unknown> | undefined,
  surfaceOp: unknown = "append",
): Record<string, unknown> {
  return {
    type: "assistant/message",
    seq,
    time,
    surfaceOp,
    data: {
      turn,
      step,
      message: {
        id: `a-${seq}`,
        role: "assistant",
        content: text === "" ? [] : [{ type: "text", text }],
        source: { kind: "model", provider: "deepseek", model: "deepseek-chat" },
      },
      ...(usage === undefined ? {} : { usage }),
    },
  };
}

function simpleSessionEvents(): Record<string, unknown>[] {
  return [
    { type: "permission/preset", seq: 0, time: 99, data: { preset: "workspace-write" } },
    sysEvent(1, "Base system prompt text."),
    headerEvent(2, TOOLS),
    { type: "step/start", seq: 3, time: 103, data: { turn: 1, step: 1 } },
    userEvent(4, "First user prompt for testing."),
    assistantEvent(5, 1, 1, "First answer.", 1000, {
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 120,
      cacheReadTokens: 95,
    }),
    { type: "step/end", seq: 6, time: 1010, data: { turn: 1, step: 1 } },
    {
      type: "tool/result",
      seq: 7,
      time: 1012,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "t-7",
          role: "tool",
          toolCallId: "call-1",
          content: [{ type: "text", text: "Tool output line one and two." }],
        },
      },
    },
    { type: "step/start", seq: 8, time: 1013, data: { turn: 1, step: 2 } },
    assistantEvent(9, 1, 2, "Second answer after tool output.", 4500, {
      inputTokens: 30,
      outputTokens: 8,
      totalTokens: 300,
    }),
    { type: "step/end", seq: 10, time: 4510, data: { turn: 1, step: 2 } },
  ];
}

function writeSessionFile(
  root: string,
  slug: string,
  dirName: string,
  rawLines: string[],
  multiFrame = true,
): string {
  const dir = join(root, slug, dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, LOG_NAME);
  const full = `${rawLines.join("\n")}\n`;
  if (multiFrame) {
    const mid = full.indexOf("\n", Math.floor(full.length / 2)) + 1;
    const first = Buffer.from(full.slice(0, mid), "utf8");
    const second = Buffer.from(full.slice(mid), "utf8");
    writeFileSync(file, Buffer.concat([zstdCompressSync(first), zstdCompressSync(second)]));
  } else {
    writeFileSync(file, zstdCompressSync(Buffer.from(full, "utf8")));
  }
  return file;
}

function writeSession(
  root: string,
  slug: string,
  sessionId: string,
  events: Record<string, unknown>[],
  dirName = sessionId,
): string {
  return writeSessionFile(root, slug, dirName, [
    headerLine(sessionId),
    ...events.map(event => JSON.stringify(event)),
  ]);
}

function runHarvestSessions(root: string) {
  return Effect.runPromise(harvestDshSessions(root).pipe(Effect.provide(services)));
}

function runHarvestFile(file: string) {
  return Effect.runPromise(harvestDshFile(file).pipe(Effect.provide(services)));
}

test("harvests completed agent steps from multi-frame sessions with exact null and prefix semantics", async () => {
  const root = tempDir();
  writeSession(root, "--proj-a", "s1", simpleSessionEvents(), "s1");
  writeSession(root, "--proj-b", "s2", simpleSessionEvents(), "session-s2");

  const summary = await runHarvestSessions(root);
  expect(summary.filesRead).toBe(2);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.stepsSkipped).toBe(0);
  expect(summary.corruptLines).toBe(0);
  expect(summary.receipts).toHaveLength(4);

  const firstSession = summary.receipts.filter(receipt => receipt.sessionId === "s1");
  expect(firstSession).toHaveLength(2);
  const firstReceipt = firstSession[0];
  const secondReceipt = firstSession[1];
  if (firstReceipt === undefined || secondReceipt === undefined)
    throw new Error("expected two receipts");

  expect(firstReceipt).toMatchObject({
    kind: "cache-step",
    harness: "dsh",
    source: "history",
    sessionId: "s1",
    seq: 5,
    at: new Date(1000).toISOString(),
    endedAtMs: 1000,
    modelKey: "deepseek/deepseek-chat",
    input: 20,
    cacheRead: 95,
    cacheWrite: null,
    costUsd: null,
    cacheTtlMs: null,
    sameModel: false,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 0,
    msSincePrevStep: null,
  });
  expect(firstReceipt.prefixTotalTokensEst).toBeGreaterThan(0);

  expect(secondReceipt).toMatchObject({
    seq: 9,
    endedAtMs: 4500,
    input: 30,
    cacheRead: null,
    cacheWrite: null,
    sameModel: true,
    systemChanged: false,
    toolsChanged: false,
    msSincePrevStep: 3500,
    prefixCommonTokensEst: firstReceipt.prefixTotalTokensEst,
  });
  expect(secondReceipt.prefixTotalTokensEst).toBeGreaterThan(firstReceipt.prefixTotalTokensEst);

  for (const receipt of summary.receipts) {
    expect(isCacheStepReceipt(receipt)).toBe(true);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("Base system prompt");
    expect(serialized).not.toContain("First user prompt");
    expect(serialized).not.toContain(root);
  }

  const again = await runHarvestSessions(root);
  expect(again.receipts).toEqual(summary.receipts);
});

test("harvestDshFile works on the alternate <slug>/session-<id> layout directly", async () => {
  const root = tempDir();
  const file = writeSession(root, "--proj", "abc-123", simpleSessionEvents(), "session-abc-123");
  const result = await runHarvestFile(file);
  expect(result.receipts).toHaveLength(2);
  expect(result.receipts[0]?.sessionId).toBe("abc-123");
  expect(result.corruptLines).toBe(0);
});

test("replays surface replacement compaction keeping head system and measuring cut prefix", async () => {
  const root = tempDir();
  const sysTokens = countRequestMessagesTokens([
    { role: "system", content: [{ type: "text", text: "Base system prompt text." }] },
  ]);
  const events: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    userEvent(2, "Old question one that is very wordy and will be compacted."),
    assistantEvent(3, 1, 1, "Old answer one.", 1000, { inputTokens: 10, outputTokens: 5 }),
    userEvent(4, "Old question two that is also long enough to matter."),
    assistantEvent(5, 1, 2, "Old answer two.", 2000, { inputTokens: 12, outputTokens: 6 }),
    {
      ...userEvent(6, "Summary of early conversation turns.", {
        op: "replace",
        startSeq: 2,
        endSeq: 5,
      }),
      sourceEventSeqs: [2, 3, 4, 5],
    },
    userEvent(7, "Follow-up question after compaction."),
    assistantEvent(8, 2, 1, "Post-compaction answer.", 12_000, {
      inputTokens: 25,
      outputTokens: 7,
      cacheReadTokens: 80,
    }),
  ];
  writeSession(root, "--proj", "comp1", events);

  const summary = await runHarvestSessions(root);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(3);
  const afterCompact = summary.receipts[2];
  if (afterCompact === undefined) throw new Error("expected third receipt");
  expect(afterCompact.systemChanged).toBe(false);
  expect(afterCompact.prefixCommonTokensEst).toBe(sysTokens);
  expect(afterCompact.prefixCommonTokensEst).toBeGreaterThan(0);
  expect(afterCompact.prefixTotalTokensEst).toBeGreaterThan(sysTokens);

  const sysReplaceEvents: Record<string, unknown>[] = [
    sysEvent(1, "Original system instructions."),
    userEvent(2, "Keep this user question."),
    assistantEvent(3, 1, 1, "Answer one.", 1000, { inputTokens: 10, outputTokens: 5 }),
    sysEvent(4, "Rewritten system instructions.", { op: "replace", startSeq: 1, endSeq: 1 }),
    assistantEvent(5, 1, 2, "Answer two.", 5000, { inputTokens: 10, outputTokens: 5 }),
  ];
  writeSession(root, "--proj", "sysrep", sysReplaceEvents);
  const sysHarvest = await runHarvestSessions(root);
  const sysRepReceipts = sysHarvest.receipts.filter(receipt => receipt.sessionId === "sysrep");
  expect(sysRepReceipts).toHaveLength(2);
  expect(sysRepReceipts[1]?.systemChanged).toBe(true);
  expect(sysRepReceipts[1]?.prefixCommonTokensEst).toBe(0);
});

test("applies image/offload message projections without changing surface membership", async () => {
  const root = tempDir();
  const sysTokens = countRequestMessagesTokens([
    { role: "system", content: [{ type: "text", text: "Base system prompt text." }] },
  ]);
  const imgUser = {
    id: "u-img",
    role: "user",
    content: [
      { type: "text", text: "Look at this image." },
      {
        type: "image",
        attachment: {
          attachmentId: "sha256:aaaaaaaaaaaaaaaa",
          mediaType: "image/png",
          bytes: 128,
          width: 16,
          height: 16,
        },
      },
    ],
    source: { kind: "user" },
  };
  const events: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    { type: "user/message", seq: 2, time: 102, surfaceOp: "append", data: imgUser },
    assistantEvent(3, 1, 1, "Saw image.", 1000, { inputTokens: 50, outputTokens: 5 }),
    {
      type: "image/offload",
      seq: 4,
      time: 2000,
      data: { targets: [{ seq: 2, imageIndexes: [0] }] },
    },
    assistantEvent(5, 1, 2, "After offload.", 6000, { inputTokens: 50, outputTokens: 5 }),
  ];
  writeSession(root, "--proj", "img1", events);

  const summary = await runHarvestSessions(root);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(2);
  expect(summary.receipts[1]?.prefixCommonTokensEst).toBe(sysTokens);

  const invalidEvents: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    userEvent(2, "No images here."),
    {
      type: "image/offload",
      seq: 3,
      time: 2000,
      data: { targets: [{ seq: 2, imageIndexes: [0] }] },
    },
    assistantEvent(4, 1, 1, "Answer.", 3000, { inputTokens: 10, outputTokens: 5 }),
  ];
  const badRoot = join(root, "bad-only");
  writeSession(badRoot, "--proj", "badimg", invalidEvents);
  const badSummary = await runHarvestSessions(badRoot);
  expect(badSummary.receipts).toEqual([]);
  expect(badSummary.filesRead).toBe(0);
  expect(badSummary.filesSkipped).toEqual([
    { file: join(badRoot, "--proj", "badimg", LOG_NAME), reason: "invalid-projection" },
  ]);
});

test("skips non-usage and malformed-usage steps without dropping them from later surface context", async () => {
  const root = tempDir();
  const noUsageText = "Aborted assistant partial text that stays in durable surface history.";
  const skippedTextTokens = countRequestMessagesTokens([
    { role: "assistant", content: [{ type: "text", text: noUsageText }] },
  ]);
  const events: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    headerEvent(2, null),
    userEvent(3, "Question one."),
    assistantEvent(4, 1, 1, "Answer one.", 1000, { inputTokens: 10, outputTokens: 5 }),
    assistantEvent(5, 1, 2, noUsageText, 1500, undefined),
    {
      type: "assistant/message",
      seq: 6,
      time: 1600,
      surfaceOp: "append",
      data: {
        step: 3,
        message: {
          id: "bad",
          role: "assistant",
          content: [{ type: "text", text: "Missing turn field" }],
          source: { kind: "model" },
        },
        usage: { inputTokens: 4, outputTokens: 2 },
      },
    },
    assistantEvent(7, 1, 3, "Answer after skipped.", 4000, { inputTokens: 15, outputTokens: 6 }),
  ];
  writeSession(root, "--proj", "skipsteps", events);

  const summary = await runHarvestSessions(root);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.stepsSkipped).toBe(2);
  expect(summary.receipts).toHaveLength(2);
  const secondReceipt = summary.receipts[1];
  const firstReceipt = summary.receipts[0];
  if (firstReceipt === undefined || secondReceipt === undefined)
    throw new Error("expected two harvested receipts");
  expect(secondReceipt.msSincePrevStep).toBe(3000);
  expect(secondReceipt.prefixCommonTokensEst).toBe(firstReceipt.prefixTotalTokensEst);
  expect(
    secondReceipt.prefixTotalTokensEst - firstReceipt.prefixTotalTokensEst,
  ).toBeGreaterThanOrEqual(skippedTextTokens);
  expect(secondReceipt.toolsChanged).toBe(false);
});

test("skips corrupt non-surface lines with count and fails closed on broken files", async () => {
  const root = tempDir();
  const goodFile = writeSession(root, "--proj", "good", simpleSessionEvents());
  writeSessionFile(root, "--proj", "corruptline", [
    headerLine("corruptline"),
    ...simpleSessionEvents()
      .slice(0, 5)
      .map(event => JSON.stringify(event)),
    "{not-valid-json",
    ...simpleSessionEvents()
      .slice(5)
      .map(event => JSON.stringify(event)),
  ]);
  writeSessionFile(root, "--proj", "badver", [headerLine("badver", 3)]);
  writeSessionFile(root, "--proj", "nohdr", [JSON.stringify(userEvent(0, "No header."))]);
  const badZstdDir = join(root, "--proj", "badzstd");
  mkdirSync(badZstdDir, { recursive: true });
  writeFileSync(join(badZstdDir, LOG_NAME), "plain text not zstd");
  const badFrameDir = join(root, "--proj", "badframe");
  mkdirSync(badFrameDir, { recursive: true });
  writeFileSync(
    join(badFrameDir, LOG_NAME),
    Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from("garbage-payload")]),
  );
  writeSession(root, "--proj", "badsurface", [
    { type: "user/message", seq: 1, time: 101, data: { id: "u", role: "user", content: [] } },
  ]);

  const summary = await runHarvestSessions(root);
  expect(summary.filesRead).toBe(2);
  expect(summary.receipts).toHaveLength(4);
  expect(summary.corruptLines).toBe(1);

  const byReason = new Map(
    summary.filesSkipped.map(skip => [skip.file.split("/").slice(-2, -1)[0] ?? "", skip.reason]),
  );
  expect(byReason.get("badver")).toBe("unsupported-version");
  expect(byReason.get("nohdr")).toBe("no-header");
  expect(byReason.get("badzstd")).toBe("no-zstd-frames");
  expect(byReason.get("badframe")).toBe("undecodable");
  expect(byReason.get("badsurface")).toBe("invalid-surface");
  expect(goodFile.endsWith(LOG_NAME)).toBe(true);
});

test("fails closed on invalid replace ranges and out-of-surface target seqs", async () => {
  const root = tempDir();
  writeSession(root, "--proj", "revrange", [
    sysEvent(1, "Sys."),
    userEvent(2, "U1."),
    userEvent(3, "U2."),
    userEvent(4, "Summary.", { op: "replace", startSeq: 3, endSeq: 2 }),
  ]);
  writeSession(root, "--proj", "nonsurface-ref", [
    { type: "request/context", seq: 0, time: 50, data: { provider: "p", model: "m" } },
    userEvent(2, "U1.", { op: "replace", startSeq: 0, endSeq: 2 }),
  ]);

  const summary = await runHarvestSessions(root);
  expect(summary.filesRead).toBe(0);
  expect(summary.receipts).toEqual([]);
  expect(summary.filesSkipped.map(skip => skip.reason).sort()).toEqual([
    "invalid-surface",
    "invalid-surface",
  ]);
});

test("skips out-of-range negative step timestamps as stepsSkipped without aborting the harvest", async () => {
  const root = tempDir();
  const events: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    userEvent(2, "Question before bad clocks."),
    assistantEvent(3, 1, 1, "Valid first answer.", 1000, { inputTokens: 10, outputTokens: 5 }),
    {
      ...assistantEvent(4, 1, 2, "Negative out-of-range date.", 0, {
        inputTokens: 8,
        outputTokens: 2,
      }),
      time: -8_640_000_000_000_001,
    },
    {
      ...assistantEvent(5, 1, 3, "Also out of date range.", 0, { inputTokens: 8, outputTokens: 2 }),
      time: -1e16,
    },
    assistantEvent(6, 1, 4, "Valid answer after bad clocks.", 5000, {
      inputTokens: 12,
      outputTokens: 6,
    }),
  ];
  writeSession(root, "--proj", "badclock", events);

  const summary = await runHarvestSessions(root);
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.stepsSkipped).toBe(2);
  expect(summary.corruptLines).toBe(0);
  expect(summary.receipts).toHaveLength(2);
  const secondReceipt = summary.receipts[1];
  expect(secondReceipt?.seq).toBe(6);
  expect(secondReceipt?.msSincePrevStep).toBe(4000);
});

test("counts non-header records with invalid seq as corruptLines without polluting surface", async () => {
  const root = tempDir();
  const events: Record<string, unknown>[] = [
    sysEvent(1, "Base system prompt text."),
    userEvent(2, "Legitimate first user question."),
    assistantEvent(3, 1, 1, "First valid answer.", 1000, { inputTokens: 10, outputTokens: 5 }),
    {
      type: "user/message",
      time: 1200,
      surfaceOp: { op: "replace", startSeq: 1, endSeq: 2 },
      data: {
        id: "no-seq",
        role: "user",
        content: [{ type: "text", text: "Unsequenced wipe attempt" }],
      },
    },
    {
      ...assistantEvent(5, 1, 2, "Negative seq step.", 1300, { inputTokens: 8, outputTokens: 2 }),
      seq: -3,
    },
    {
      ...assistantEvent(6, 1, 3, "Fractional seq step.", 1400, { inputTokens: 8, outputTokens: 2 }),
      seq: 6.5,
    },
    assistantEvent(10, 1, 4, "Second valid answer.", 9000, { inputTokens: 15, outputTokens: 6 }),
  ];
  writeSession(root, "--proj", "badseq", events);

  const summary = await runHarvestSessions(root);
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.corruptLines).toBe(3);
  expect(summary.stepsSkipped).toBe(0);
  expect(summary.receipts).toHaveLength(2);
  const firstReceipt = summary.receipts[0];
  const secondReceipt = summary.receipts[1];
  expect(firstReceipt?.seq).toBe(3);
  expect(secondReceipt?.seq).toBe(10);
  expect(secondReceipt?.systemChanged).toBe(false);
  expect(secondReceipt?.prefixCommonTokensEst).toBe(firstReceipt?.prefixTotalTokensEst);
});
