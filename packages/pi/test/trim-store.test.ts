import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  DEFAULT_RETENTION,
  hasOmissionMapping,
  pruneOmissions,
  storeOmission,
} from "@jwitmann/vcc-brain-core/context/store";
import { countTextTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import { afterEach, describe, expect, test } from "vitest";
import {
  maybeTrimPiContext,
  piStateRoots,
  planAndStorePiTrim,
  registerPiContextManagement,
} from "../src/context-handler.ts";
import { planPiTrim } from "../src/context-trim.ts";
import {
  createPiSessionRuntime,
  ensurePiSessionHydrated,
  setPiBrainAvailable,
} from "../src/session-runtime.ts";

type RegisteredTool = {
  readonly name: string;
  readonly execute: (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ readonly content: Array<{ readonly text: string }> }>;
};

function captureTools(): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  registerPiContextManagement(
    {
      on: () => undefined,
      registerTool: (definition: { readonly name: string }) => {
        tools.set(definition.name, definition as unknown as RegisteredTool);
      },
    } as never,
    createPiSessionRuntime(),
  );
  return tools;
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  } as unknown as ToolResultMessage;
}

function sessionCtx(sessionDir: string, sessionID: string) {
  return {
    sessionManager: {
      getSessionId: () => sessionID,
      getSessionDir: () => sessionDir,
    },
  };
}

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-trim-store-"));
  dirs.push(dir);
  return dir;
}

describe("planAndStorePiTrim with position-independent keys and retention", () => {
  test("second pass reports total removedTokens and omissionCount over pre-existing IDs with zero fresh", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    const body = "x".repeat(6_000);
    const messages = [toolResult("t1", body), toolResult("t2", body), toolResult("t3", body)];
    const policy = DEFAULT_RETENTION;

    const first = await planAndStorePiTrim(messages, 1, omittedRoot, "s1", {
      policy,
      lastSweepAt: null,
      now: Date.now(),
    });
    expect(first.freshOmissionCount).toBe(2);
    expect(first.omissionCount).toBe(2);

    const second = await planAndStorePiTrim(messages, 1, omittedRoot, "s1", {
      policy,
      lastSweepAt: first.lastOmissionFullSweepAt,
      now: Date.now(),
    });
    expect(second.freshOmissionCount).toBe(0);
    expect(second.omissionCount).toBe(second.replacements.length);
    expect(second.omissionCount).toBe(2);
    expect(second.removedTokens).toBeGreaterThan(0);

    const planned = planPiTrim(messages, 1);
    const tokensByIndex = new Map(
      planned.requests.map(request => [request.messageIndex, request.tokens]),
    );
    let expectedRemoved = 0;
    for (const replacement of second.replacements) {
      expectedRemoved += Math.max(
        0,
        (tokensByIndex.get(replacement.messageIndex) ?? 0) - countTextTokens(replacement.notice),
      );
    }
    expect(second.removedTokens).toBe(expectedRemoved);
  });

  test("keys stay bound to toolCallId across message index shifts and notices stay identical", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    const body = "y".repeat(6_000);
    const policy = DEFAULT_RETENTION;

    const first = await planAndStorePiTrim(
      [toolResult("a", body), toolResult("b", body)],
      0,
      omittedRoot,
      "s2",
      { policy, lastSweepAt: null, now: Date.now() },
    );
    expect(first.replacements).toHaveLength(2);

    const second = await planAndStorePiTrim(
      [toolResult("c", body), toolResult("a", body), toolResult("b", body)],
      0,
      omittedRoot,
      "s2",
      { policy, lastSweepAt: first.lastOmissionFullSweepAt, now: Date.now() },
    );
    expect(second.freshOmissionCount).toBe(1);
    expect(second.omissionCount).toBe(3);
    const noticeAFirst = first.replacements.find(
      replacement => replacement.messageIndex === 0,
    )?.notice;
    const noticeASecond = second.replacements.find(
      replacement => replacement.messageIndex === 1,
    )?.notice;
    const noticeBFirst = first.replacements.find(
      replacement => replacement.messageIndex === 1,
    )?.notice;
    const noticeBSecond = second.replacements.find(
      replacement => replacement.messageIndex === 2,
    )?.notice;
    expect(noticeASecond).toBe(noticeAFirst);
    expect(noticeBSecond).toBe(noticeBFirst);
  });

  test("configured count sweep prunes old payloads while keeping tombstone rows and identical notices", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    const body = "z".repeat(6_000);
    for (const id of ["old1", "old2", "old3"]) {
      await storeOmission(omittedRoot, "s3", `pi:${id}:output`, body);
    }

    const messages = [
      toolResult("old1", body),
      toolResult("old2", body),
      toolResult("old3", body),
      toolResult("fresh", body),
    ];
    const retention = {
      policy: { maxAgeMs: null, maxPayloads: 3, maxBytes: null },
      lastSweepAt: null,
      now: Date.now(),
    };
    const first = await planAndStorePiTrim(messages, 0, omittedRoot, "s3", retention);
    expect(first.replacements).toHaveLength(4);

    // Fresh batch's file (omitted-004) protected; oldest unprotected omitted-001 unlinked.
    expect(existsSync(`${omittedRoot}/s3/omitted-001`)).toBe(false);
    expect(existsSync(`${omittedRoot}/s3/omitted-004`)).toBe(true);
    expect(existsSync(`${omittedRoot}/s3/index.jsonl`)).toBe(true);

    const second = await planAndStorePiTrim(messages, 0, omittedRoot, "s3", {
      policy: { maxAgeMs: null, maxPayloads: null, maxBytes: null },
      lastSweepAt: first.lastOmissionFullSweepAt,
      now: Date.now() + 10_000,
    });
    expect(second.replacements.map(replacement => replacement.notice)).toEqual(
      first.replacements.map(replacement => replacement.notice),
    );
    expect(existsSync(`${omittedRoot}/s3/omitted-001`)).toBe(false);
  });

  test("full sweep throttles within 5 minutes and resumes after interval", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    const body = "b".repeat(6_000);
    await storeOmission(omittedRoot, "s4", "pi:pre:output", body);

    const preSeedNow = Date.now();
    const messages = [toolResult("pre", body), toolResult("new", body)];

    // First call lastSweepAt null -> full sweep runs; pre-seeded omitted-001 unprotected by fresh batch omitted-002.
    const first = await planAndStorePiTrim(messages, 0, omittedRoot, "s4", {
      policy: { maxAgeMs: null, maxPayloads: null, maxBytes: 1_000 },
      lastSweepAt: null,
      now: preSeedNow,
    });
    expect(first.lastOmissionFullSweepAt).toBe(preSeedNow);
    expect(existsSync(`${omittedRoot}/s4/omitted-001`)).toBe(false);

    // Add non-protected omitted-003 via separate store, then pass lastSweepAt within 5 min -> full sweep skipped.
    await storeOmission(omittedRoot, "s4", "pi:extra:output", body);
    expect(existsSync(`${omittedRoot}/s4/omitted-003`)).toBe(true);
    await planAndStorePiTrim(messages, 0, omittedRoot, "s4", {
      policy: { maxAgeMs: null, maxPayloads: null, maxBytes: 1_000 },
      lastSweepAt: preSeedNow,
      now: preSeedNow + 60_000,
    });
    expect(existsSync(`${omittedRoot}/s4/omitted-003`)).toBe(true);

    // Beyond 5 min interval -> full sweep runs and unlinks non-protected omitted-003.
    const third = await planAndStorePiTrim(messages, 0, omittedRoot, "s4", {
      policy: { maxAgeMs: null, maxPayloads: null, maxBytes: 1_000 },
      lastSweepAt: preSeedNow,
      now: preSeedNow + 6 * 60_000,
    });
    expect(third.lastOmissionFullSweepAt).toBe(preSeedNow + 6 * 60_000);
    expect(existsSync(`${omittedRoot}/s4/omitted-003`)).toBe(false);
  });
});

describe("Pi vcc-brain-read_omitted pruned vs missing messages", () => {
  test("pruned mapping returns pruned message and never-stored returns missing message", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    await storeOmission(omittedRoot, "tool-session", "toolu_1:output", "payload");
    await pruneOmissions(
      omittedRoot,
      "tool-session",
      { maxAgeMs: 0, maxPayloads: null, maxBytes: null },
      Date.now(),
      null,
    );

    const tool = captureTools().get("vcc-brain-read_omitted");
    if (!tool) throw new Error("read_omitted tool not registered");
    const pruned = await tool.execute(
      "t1",
      { contentID: "omitted-001" },
      null,
      null,
      sessionCtx(dir, "tool-session"),
    );
    expect(pruned.content[0]?.text).toContain("pruned by retention limits");
    expect(pruned.content[0]?.text).not.toContain("No omitted content found");

    const missing = await tool.execute(
      "t2",
      { contentID: "omitted-999" },
      null,
      null,
      sessionCtx(dir, "tool-session"),
    );
    expect(missing.content[0]?.text).toContain(
      "No omitted content found for Content ID: omitted-999",
    );
  });
});

function textOf(message: ToolResultMessage | undefined): string {
  const part = message?.content[0];
  return part !== undefined && "text" in part && typeof part.text === "string" ? part.text : "";
}

describe("planAndStorePiTrim full-sweep stamp honesty", () => {
  test("returns null stamp when no candidates exist or store fails, and keeps stamp when throttled", async () => {
    const dir = await tempDir();
    const { omittedRoot } = piStateRoots(dir);
    const body = "x".repeat(6_000);
    const messages = [toolResult("t1", body), toolResult("t2", body), toolResult("t3", body)];
    const policy = DEFAULT_RETENTION;

    const noCandidates = await planAndStorePiTrim(messages, 5, omittedRoot, "s-empty", {
      policy,
      lastSweepAt: null,
      now: 50_000,
    });
    expect(noCandidates.replacements).toEqual([]);
    expect(noCandidates.lastOmissionFullSweepAt).toBeNull();

    const storeFailed = await planAndStorePiTrim(messages, 1, omittedRoot, "../escape", {
      policy,
      lastSweepAt: null,
      now: 50_000,
    });
    expect(storeFailed.replacements).toEqual([]);
    expect(storeFailed.lastOmissionFullSweepAt).toBeNull();

    const swept = await planAndStorePiTrim(messages, 1, omittedRoot, "s-swept", {
      policy,
      lastSweepAt: null,
      now: 50_000,
    });
    expect(swept.lastOmissionFullSweepAt).toBe(50_000);

    const throttled = await planAndStorePiTrim(messages, 1, omittedRoot, "s-swept", {
      policy,
      lastSweepAt: swept.lastOmissionFullSweepAt,
      now: 60_000,
    });
    expect(throttled.lastOmissionFullSweepAt).toBe(50_000);
  });
});

describe("maybeTrimPiContext receipt audit gating", () => {
  const body = "y".repeat(8_000);

  function freshMessages(): ToolResultMessage[] {
    return [toolResult("t1", body), toolResult("t2", body), toolResult("t3", body)];
  }

  function ctxFor(sessionDir: string, sessionID: string): never {
    return {
      sessionManager: {
        getSessionId: () => sessionID,
        getSessionDir: () => sessionDir,
      },
      getContextUsage: () => ({ tokens: 90_000, contextWindow: 100_000 }),
      hasUI: false,
    } as never;
  }

  const loadBlock = async () => ({
    contextManagement: {
      enabled: true,
      ratio: 0.8,
      hardCapTokens: 200_000,
      keepRecentTurns: 1,
    },
  });

  test("pure re-trim pass re-applies notices without writing a second trim receipt", async () => {
    const dir = await tempDir();
    const sessionID = "s-pure";
    const { receiptRoot } = piStateRoots(dir);
    const runtime = createPiSessionRuntime();
    setPiBrainAvailable(runtime, sessionID, true);
    const ctx = ctxFor(dir, sessionID);

    const first = freshMessages();
    await maybeTrimPiContext(first, ctx, runtime, loadBlock);
    expect(textOf(first[0])).not.toBe(body);
    expect(textOf(first[0])).toContain("omitted-");

    const second = freshMessages();
    await maybeTrimPiContext(second, ctx, runtime, loadBlock);
    expect(textOf(second[0])).toContain("omitted-");

    const receipts = await readReceipts(receiptRoot, sessionID);
    expect(receipts.ok).toBe(true);
    const trims = receipts.ok ? receipts.value.filter(entry => entry.kind === "trim") : [];
    expect(trims).toHaveLength(1);
    if (trims[0]?.kind === "trim") {
      expect(trims[0].omissions).toBe(2);
      expect(trims[0].tokens).toBe(90_000);
    }
    expect(runtime.unreceiptedTrim.has(sessionID)).toBe(false);
  });

  test("failed receipt write blocks mutation on every pass until a receipt lands", async () => {
    const dir = await tempDir();
    const sessionID = "s-debt";
    const { omittedRoot, receiptRoot } = piStateRoots(dir);
    const runtime = createPiSessionRuntime();
    setPiBrainAvailable(runtime, sessionID, true);
    const ctx = ctxFor(dir, sessionID);

    // A regular file at receiptRoot makes mkdir(receiptRoot) fail, so receipt
    // writes fail deterministically without depending on chmod permissions.
    await mkdir(dirname(receiptRoot), { recursive: true });
    await writeFile(receiptRoot, "blocked", "utf8");

    const turn1 = freshMessages();
    await maybeTrimPiContext(turn1, ctx, runtime, loadBlock);
    expect(textOf(turn1[0])).toBe(body);

    const mapped = await hasOmissionMapping(omittedRoot, sessionID, "omitted-001");
    expect(mapped.ok && mapped.value).toBe(true);

    // Turn 2 stores zero fresh IDs because turn 1 persisted them: debt must
    // still force a receipt attempt before any notice is applied.
    const turn2 = freshMessages();
    await maybeTrimPiContext(turn2, ctx, runtime, loadBlock);
    expect(textOf(turn2[0])).toBe(body);
    expect(runtime.unreceiptedTrim.has(sessionID)).toBe(true);

    await rm(receiptRoot, { force: true });

    const turn3 = freshMessages();
    await maybeTrimPiContext(turn3, ctx, runtime, loadBlock);
    expect(textOf(turn3[0])).toContain("omitted-");
    expect(runtime.unreceiptedTrim.has(sessionID)).toBe(false);

    const turn4 = freshMessages();
    await maybeTrimPiContext(turn4, ctx, runtime, loadBlock);
    expect(textOf(turn4[0])).toContain("omitted-");

    const receipts = await readReceipts(receiptRoot, sessionID);
    expect(receipts.ok).toBe(true);
    const trims = receipts.ok ? receipts.value.filter(entry => entry.kind === "trim") : [];
    expect(trims).toHaveLength(1);

    const restarted = createPiSessionRuntime();
    await ensurePiSessionHydrated(restarted, receiptRoot, piStateRoots(dir).base, sessionID);
    expect(restarted.triggerState.get(sessionID)?.fired.ratio).toBe(90_000);
  });
});

test("maybeTrimPiContext skips tuck_recall locators and tiny outputs while trimming large outputs", async () => {
  const dir = await tempDir();
  const sessionID = "s-coexist-trim";
  const { receiptRoot } = piStateRoots(dir);
  const runtime = createPiSessionRuntime();
  setPiBrainAvailable(runtime, sessionID, true);
  const context = {
    sessionManager: {
      getSessionId: () => sessionID,
      getSessionDir: () => dir,
    },
    getContextUsage: () => ({ tokens: 90_000, contextWindow: 100_000 }),
    hasUI: false,
  } as never;
  const loadBlock = async () => ({
    contextManagement: { enabled: true, ratio: 0.8, hardCapTokens: 200_000, keepRecentTurns: 0 },
  });
  const locatorText = `head [pi-tuck: characters 10-2000 of 3000 are not shown; read them with tuck_recall {"entryId":"e1","offset":10}] ${"x".repeat(3_000)}`;
  const tinyText = "brief";
  const bigText = "y".repeat(8_000);
  const messages = [
    toolResult("t1", locatorText),
    toolResult("t2", tinyText),
    toolResult("t3", bigText),
  ];
  await maybeTrimPiContext(messages, context, runtime, loadBlock);
  expect(textOf(messages[0])).toBe(locatorText);
  expect(textOf(messages[1])).toBe(tinyText);
  expect(textOf(messages[2])).toContain("<tool-output-omission-notice>");
  const receipts = await readReceipts(receiptRoot, sessionID);
  expect(receipts.ok && receipts.value.filter(entry => entry.kind === "trim")).toHaveLength(1);
});
