import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { isCacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  countRequestMessagesTokens,
  type RequestMessage,
} from "@jwitmann/vcc-brain-core/context/tokens";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import { harvestPiFile, harvestPiSessions, PiHarvestError } from "../src/commands/telemetry/pi.ts";

const services = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-pi-harvest-"));
}, 30_000);

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
}, 30_000);

type Entry = Record<string, unknown>;

function header(sessionId: string, version = 3): string {
  return JSON.stringify({
    type: "session",
    version,
    id: sessionId,
    timestamp: "2026-11-29T07:58:00.000Z",
    cwd: "/tmp/pi-project",
  });
}

function baseEntry(id: string, parentId: string | null, type: string, iso: string): Entry {
  return { type, id, parentId, timestamp: iso };
}

function systemMessageEntry(id: string, parentId: string | null, text: string, ms: number): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: { role: "system", content: text, timestamp: ms },
  };
}

function userMessageEntry(id: string, parentId: string | null, text: string, ms: number): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: { role: "user", content: [{ type: "text", text }], timestamp: ms },
  };
}

function assistantMessageEntry(
  id: string,
  parentId: string | null,
  content: unknown[],
  ms: number,
  stopReason: string,
  usage: Record<string, unknown> | null = {
    input: 20,
    output: 5,
    cacheRead: 100,
    cacheWrite: 0,
    totalTokens: 125,
    cost: { total: 0.001 },
  },
  provider = "kimi-coding",
  model = "kimi-for-coding",
): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: {
      role: "assistant",
      content,
      timestamp: ms,
      provider,
      model,
      stopReason,
      ...(usage === null ? {} : { usage }),
    },
  };
}

function toolResultEntry(id: string, parentId: string | null, text: string, ms: number): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: ms,
    },
  };
}

function writeSessionJsonl(slug: string, fileName: string, lines: string[]): string {
  const dir = join(directory, slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

function writeEntries(slug: string, fileName: string, sessionId: string, entries: Entry[]): string {
  return writeSessionJsonl(slug, fileName, [
    header(sessionId),
    ...entries.map(entry => JSON.stringify(entry)),
  ]);
}

function runHarvestSessions(root: string) {
  return Effect.runPromise(harvestPiSessions(root).pipe(Effect.provide(services)));
}

test("harvests active-path Pi steps with role/block mapping, cost.total, null seq, and pre-response prefix", async () => {
  writeEntries("--proj", "s1.jsonl", "pi-sess-1", [
    systemMessageEntry("m_sys", null, "Pi base system prompt.", 1_000),
    userMessageEntry("m_u1", "m_sys", "Read the file and explain.", 2_000),
    assistantMessageEntry(
      "m_a1",
      "m_u1",
      [
        {
          type: "thinking",
          thinking: "Should read src/a.ts",
          thinkingSignature: "SIG_SECRET_BLOB",
        },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/a.ts" } },
      ],
      5_000,
      "toolUse",
      {
        input: 100,
        output: 20,
        cacheRead: 500,
        cacheWrite: 0,
        totalTokens: 620,
        cost: { total: 0.002 },
      },
    ),
    toolResultEntry("m_tr1", "m_a1", "File contents returned here.", 6_000),
    assistantMessageEntry(
      "m_a2",
      "m_tr1",
      [{ type: "text", text: "Here is what the file does.", textSignature: "TEXT_SIG_SECRET" }],
      10_000,
      "stop",
      {
        input: 50,
        output: 30,
        cacheRead: 600,
        cacheWrite: 40,
        totalTokens: 720,
        cost: { total: 0.0045 },
      },
    ),
  ]);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesRead).toBe(1);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.stepsSkipped).toBe(0);
  expect(summary.corruptLines).toBe(0);
  expect(summary.duplicateSessionsSkipped).toBe(0);
  expect(summary.receipts).toHaveLength(2);

  const first = summary.receipts[0];
  const second = summary.receipts[1];
  if (first === undefined || second === undefined) throw new Error("expected two receipts");

  expect(first).toMatchObject({
    kind: "cache-step",
    harness: "pi",
    source: "history",
    sessionId: "pi-sess-1",
    seq: null,
    endedAtMs: 5_000,
    at: new Date(5_000).toISOString(),
    modelKey: "kimi-coding/kimi-for-coding",
    input: 100,
    cacheRead: 500,
    cacheWrite: 0,
    costUsd: 0.002,
    cacheTtlMs: null,
    sameModel: false,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 0,
    msSincePrevStep: null,
  });
  expect(first.prefixTotalTokensEst).toBeGreaterThan(0);

  expect(second).toMatchObject({
    endedAtMs: 10_000,
    cacheRead: 600,
    cacheWrite: 40,
    costUsd: 0.0045,
    sameModel: true,
    systemChanged: false,
    toolsChanged: false,
    msSincePrevStep: 5_000,
    prefixCommonTokensEst: first.prefixTotalTokensEst,
  });
  expect(second.prefixTotalTokensEst).toBeGreaterThan(first.prefixTotalTokensEst);

  for (const receipt of summary.receipts) {
    expect(isCacheStepReceipt(receipt)).toBe(true);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("SIG_SECRET_BLOB");
    expect(serialized).not.toContain("TEXT_SIG_SECRET");
    expect(serialized).not.toContain("Pi base system prompt");
    expect(serialized).not.toContain("File contents returned");
    expect(serialized).not.toContain(directory);
  }

  const again = await runHarvestSessions(directory);
  expect(again.receipts).toEqual(summary.receipts);
}, 30_000);

test("skips error and aborted assistant turns into stepsSkipped while keeping them in later context", async () => {
  writeEntries("--proj", "s1.jsonl", "pi-sess-2", [
    systemMessageEntry("s", null, "System.", 100),
    assistantMessageEntry("a_ok", "s", [{ type: "text", text: "Good" }], 1000, "stop"),
    assistantMessageEntry(
      "a_ab",
      "a_ok",
      [{ type: "text", text: "Aborted partial text" }],
      2000,
      "aborted",
      {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { total: 0 },
      },
    ),
    assistantMessageEntry("a_err", "a_ab", [], 3000, "error", null),
    assistantMessageEntry(
      "a_len",
      "a_err",
      [{ type: "text", text: "Max tokens text" }],
      4000,
      "length",
    ),
  ]);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(2);
  expect(summary.stepsSkipped).toBe(2);
  expect(summary.receipts[1]?.msSincePrevStep).toBe(3000);
}, 30_000);

test("walks parentId branch to last leaf rather than file order so abandoned side branches never mix", async () => {
  const forkEntries: Entry[] = [
    systemMessageEntry("s", null, "Sys.", 100),
    userMessageEntry("u1", "s", "Common start", 200),
    assistantMessageEntry(
      "a_common",
      "u1",
      [{ type: "text", text: "Common answer" }],
      1000,
      "stop",
    ),
    userMessageEntry("u_side", "a_common", "Side branch question text", 1500),
    assistantMessageEntry(
      "a_side",
      "u_side",
      [{ type: "text", text: "Side branch assistant answer" }],
      2000,
      "stop",
    ),
    userMessageEntry("u_main", "a_common", "Main branch question text", 2500),
    assistantMessageEntry(
      "a_main",
      "u_main",
      [{ type: "text", text: "Main branch assistant answer" }],
      3000,
      "stop",
    ),
  ];
  writeEntries("--proj", "branched.jsonl", "pi-branched", forkEntries);

  const leafSideEntries = [
    forkEntries[0],
    forkEntries[1],
    forkEntries[2],
    forkEntries[5],
    forkEntries[3],
    forkEntries[4],
  ].filter((entry): entry is Entry => entry !== undefined);
  writeEntries("--proj", "leaf-side.jsonl", "pi-leaf-side", leafSideEntries);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.filesRead).toBe(2);

  const mainBranch = summary.receipts.filter(receipt => receipt.sessionId === "pi-branched");
  expect(mainBranch.map(receipt => receipt.endedAtMs)).toEqual([1000, 3000]);

  const sideLeafBranch = summary.receipts.filter(receipt => receipt.sessionId === "pi-leaf-side");
  expect(sideLeafBranch.map(receipt => receipt.endedAtMs)).toEqual([1000, 2000]);

  // Harvested receipts plus skipped steps equal total assistant entries across both files.
  expect(summary.receipts).toHaveLength(4);
  expect(summary.stepsSkipped).toBe(1);
}, 30_000);

test("applies context_edit replacement null, content replacement rules, and only latest edit after step time", async () => {
  const entries: Entry[] = [
    systemMessageEntry("s", null, "System prompt stays.", 100),
    userMessageEntry("u1", "s", "Original user text", 200),
    userMessageEntry("u2", "u1", "User text to omit", 300),
    assistantMessageEntry("a1", "u2", [{ type: "text", text: "Assistant text" }], 1000, "stop"),
    {
      ...baseEntry("ce1", "a1", "context_edit", "2026-11-29T00:00:01.500Z"),
      targetId: "u2",
      replacement: null,
    },
    userMessageEntry("u3", "ce1", "Next question", 2000),
    assistantMessageEntry("a2", "u3", [{ type: "text", text: "Second answer" }], 3000, "stop"),
    {
      ...baseEntry("ce2", "a2", "context_edit", "2026-11-29T00:00:03.500Z"),
      targetId: "u1",
      replacement: { content: "Replaced user text after edit" },
    },
    assistantMessageEntry("a3", "ce2", [{ type: "text", text: "Third answer" }], 4000, "stop"),
  ];
  writeEntries("--proj", "edit.jsonl", "pi-edit", entries);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(3);
  const [first, second, third] = summary.receipts;
  if (!first || !second || !third) throw new Error("expected 3 receipts");

  // Step 2 omits `u2`, so its common prefix with step 1 stops after `u1` (index 1).
  expect(second.systemChanged).toBe(false);
  expect(second.prefixCommonTokensEst).toBeGreaterThan(0);
  expect(second.prefixCommonTokensEst).toBeLessThan(second.prefixTotalTokensEst);

  // Step 3 replaces `u1` content at index 1, cutting its common prefix
  // with step 2 to `system` only.
  expect(third.prefixCommonTokensEst).toBeLessThan(second.prefixCommonTokensEst);
}, 30_000);

test("reconstructs compaction with firstKeptEntryId retention, exact summary wrapper, and systemMessage", async () => {
  const systemPrompt = "Pi base system prompt at start.";
  const compactionSystemMessage = {
    role: "system",
    content: "Compaction boundary system prompt",
    timestamp: 2500,
  };
  const entries: Entry[] = [
    systemMessageEntry("s0", null, systemPrompt, 100),
    userMessageEntry("u1", "s0", "Early message one to compact", 200),
    userMessageEntry("u_keep", "u1", "Kept anchor message after compaction", 300),
    userMessageEntry("u2", "u_keep", "Early message two after keep", 400),
    {
      ...baseEntry("c1", "u2", "compaction", "2026-11-29T00:00:02.600Z"),
      summary: "Summary of compacted early history.",
      firstKeptEntryId: "u_keep",
      tokensBefore: 5000,
      systemMessage: compactionSystemMessage,
    },
    userMessageEntry("u3", "c1", "Post compaction user question", 3000),
    assistantMessageEntry(
      "a_post",
      "u3",
      [{ type: "text", text: "Post compaction answer" }],
      5000,
      "stop",
    ),
  ];
  writeEntries("--proj", "comp.jsonl", "pi-comp", entries);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(1);
  const step = summary.receipts[0];
  if (!step) throw new Error("expected one receipt");

  writeEntries("--proj", "comp.jsonl", "pi-comp", [
    ...entries,
    assistantMessageEntry(
      "a_post2",
      "a_post",
      [{ type: "text", text: "Second post answer" }],
      7000,
      "stop",
    ),
  ]);
  const summary2 = await runHarvestSessions(directory);
  expect(summary2.receipts).toHaveLength(2);
  const firstStep = summary2.receipts[0];
  const secondStep = summary2.receipts[1];
  if (!firstStep || !secondStep) throw new Error("expected two receipts");
  expect(firstStep.prefixCommonTokensEst).toBe(0);
  expect(secondStep.prefixCommonTokensEst).toBe(firstStep.prefixTotalTokensEst);
  expect(secondStep.sameModel).toBe(true);
}, 30_000);

test("maps custom_message and branch_summary through convertToLlm semantics and falls back model_change modelKey", async () => {
  const entries: Entry[] = [
    systemMessageEntry("s", null, "Sys.", 100),
    {
      ...baseEntry("mc", "s", "model_change", "2026-11-29T00:00:00.200Z"),
      provider: "fallback-prov",
      modelId: "fallback-model",
    },
    {
      ...baseEntry("cm", "mc", "custom_message", "2026-11-29T00:00:00.300Z"),
      customType: "test-ext",
      content: [{ type: "text", text: "Custom injected instruction text" }],
      display: true,
    },
    {
      ...baseEntry("bs", "cm", "branch_summary", "2026-11-29T00:00:00.400Z"),
      summary: "Branch summary body",
      fromId: "x",
    },
    {
      ...assistantMessageEntry("a1", "bs", [{ type: "text", text: "Answer" }], 5000, "stop"),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Answer" }],
        timestamp: 5000,
        stopReason: "stop",
        usage: {
          input: 15,
          output: 5,
          cacheRead: 20,
          cacheWrite: 0,
          totalTokens: 40,
          cost: { total: 0.0003 },
        },
        // omit provider and model to exercise model_change fallback
      },
    },
  ];
  writeEntries("--proj", "custom.jsonl", "pi-custom", entries);
  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(1);
  expect(summary.receipts[0]?.modelKey).toBe("fallback-prov/fallback-model");
  expect(summary.receipts[0]?.prefixTotalTokensEst).toBeGreaterThan(0);
}, 30_000);

test("counts corrupt lines and skips no-header or wrong-version files with exact reasons and deduplicates session ids across files", async () => {
  writeSessionJsonl("--proj", "a-good.jsonl", [
    header("dup-id"),
    JSON.stringify(systemMessageEntry("s", null, "Sys.", 100)),
    "{broken-json",
    JSON.stringify({
      type: "message",
      id: "badmsg",
      parentId: "s",
      timestamp: "2026-11-29T00:00:00Z",
      message: null,
    }),
    JSON.stringify(assistantMessageEntry("a1", "s", [{ type: "text", text: "ok" }], 1000, "stop")),
  ]);
  writeSessionJsonl("--proj", "z-dup.jsonl", [
    header("dup-id"),
    JSON.stringify(
      assistantMessageEntry("x1", null, [{ type: "text", text: "dup" }], 2000, "stop"),
    ),
  ]);
  writeSessionJsonl("--proj", "badversion.jsonl", [header("v2", 2)]);
  writeSessionJsonl("--proj", "noheader.jsonl", [
    JSON.stringify(userMessageEntry("u", null, "no header", 100)),
  ]);

  const summary = await runHarvestSessions(directory);
  // `a-good.jsonl` sorts before `z-dup.jsonl` and wins the `dup-id` session id.
  expect(summary.filesRead).toBe(2);
  expect(summary.filesSkipped).toHaveLength(2);
  const byName = new Map(
    summary.filesSkipped.map(skip => [skip.file.split("/").pop(), skip.reason]),
  );
  expect(byName.get("badversion.jsonl")).toBe("unsupported-version");
  expect(byName.get("noheader.jsonl")).toBe("no-header");
  expect(byName.has("z-dup.jsonl")).toBe(false);

  expect(summary.duplicateSessionsSkipped).toBe(1);
  expect(summary.receipts).toHaveLength(1);
  expect(summary.receipts[0]?.endedAtMs).toBe(1000);
  expect(summary.corruptLines).toBe(2); // broken JSON line + message with null envelope
  expect(summary.stepsSkipped).toBe(0);

  const fileResult = await Effect.runPromise(
    harvestPiFile(join(directory, "--proj", "noheader.jsonl")).pipe(
      Effect.provide(services),
      Effect.result,
    ),
  );
  expect(fileResult._tag).toBe("Failure");
  if (fileResult._tag === "Failure" && fileResult.failure instanceof PiHarvestError) {
    expect(fileResult.failure.reason).toBe("no-header");
  } else {
    throw new Error("expected PiHarvestError failure");
  }
}, 30_000);

const COMPACTION_WRAP_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_WRAP_SUFFIX = "\n</summary>";

function textMessageTokens(role: "system" | "user" | "assistant", text: string): number {
  const message: RequestMessage = { role, content: [{ type: "text", text }] };
  return countRequestMessagesTokens([message]);
}

function sectionsSystemEntry(
  id: string,
  parentId: string | null,
  messageFields: Entry,
  ms: number,
): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: { role: "system", content: "", timestamp: ms, ...messageFields },
  };
}

function bashExecutionEntry(id: string, parentId: string | null, fields: Entry, ms: number): Entry {
  return {
    ...baseEntry(id, parentId, "message", new Date(ms).toISOString()),
    message: { role: "bashExecution", timestamp: ms, ...fields },
  };
}

test("counts sectioned system prompt text and tracks section removals and tool changes", async () => {
  const preamble = "You are Pi, a precise coding assistant operating in a repository. ".repeat(12);
  const rulesV1 = "Always run focused tests before declaring completion.";
  const rulesV2 = "Always run the complete test suite, lint, and typecheck before completion.";
  const toolDeclaration = (name: string, descriptionPrefix: string): Entry => ({
    name,
    description: `${descriptionPrefix} ${"tool schema padding description words ".repeat(80)}`,
    parameters: { type: "object", properties: { path: { type: "string" } } },
  });
  const readTool = toolDeclaration("read", "Read a file from disk");
  const bashTool = toolDeclaration("bash", "Run a shell command");
  const grepTool = toolDeclaration("grep", "Search file contents");

  const firstUser = "First question about the code";
  const secondUser = "Second question about tools";
  const thirdUser = "Third question after section removal";
  const fourthUser = "Fourth question unchanged tools and sections";
  const firstAnswer = "First answer";
  const secondAnswer = "Second answer";

  const s1Text = `${preamble}\n\n${rulesV1}`;
  const baseLines = [
    header("pi-sections"),
    JSON.stringify(
      sectionsSystemEntry(
        "s1",
        null,
        {
          sections: { preamble, rules: rulesV1 },
          toolsAdded: [readTool, bashTool],
        },
        100,
      ),
    ),
    JSON.stringify(userMessageEntry("u1", "s1", firstUser, 200)),
    JSON.stringify(
      assistantMessageEntry("a1", "u1", [{ type: "text", text: firstAnswer }], 1000, "stop"),
    ),
    JSON.stringify(
      sectionsSystemEntry(
        "s2",
        "a1",
        {
          sections: { rules: rulesV2 },
          toolsAdded: [grepTool],
        },
        1500,
      ),
    ),
    JSON.stringify(userMessageEntry("u2", "s2", secondUser, 1600)),
    JSON.stringify(
      assistantMessageEntry("a2", "u2", [{ type: "text", text: secondAnswer }], 2000, "stop"),
    ),
    JSON.stringify(
      sectionsSystemEntry(
        "s3",
        "a2",
        {
          sections: { rules: null },
          toolsRemoved: [{ name: "bash" }],
        },
        2500,
      ),
    ),
    JSON.stringify(userMessageEntry("u3", "s3", thirdUser, 2600)),
    JSON.stringify(
      assistantMessageEntry("a3", "u3", [{ type: "text", text: "Third answer" }], 3000, "stop"),
    ),
    JSON.stringify(userMessageEntry("u4", "a3", fourthUser, 3600)),
    JSON.stringify(
      assistantMessageEntry("a4", "u4", [{ type: "text", text: "Fourth answer" }], 4000, "stop"),
    ),
  ];
  writeSessionJsonl("--proj", "sections.jsonl", baseLines);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(4);
  const [first, second, third, fourth] = summary.receipts;
  if (!first || !second || !third || !fourth) throw new Error("expected 4 receipts");

  const tokensS1 = textMessageTokens("system", s1Text);
  const tokensU1 = textMessageTokens("user", firstUser);
  const tokensA1 = textMessageTokens("assistant", firstAnswer);
  const tokensS2 = textMessageTokens("system", rulesV2);
  const tokensU2 = textMessageTokens("user", secondUser);
  const tokensA2 = textMessageTokens("assistant", secondAnswer);
  const tokensS3 = textMessageTokens("system", "");
  const tokensU3 = textMessageTokens("user", thirdUser);
  const tokensA3 = textMessageTokens("assistant", "Third answer");
  const tokensU4 = textMessageTokens("user", fourthUser);

  expect(first.prefixTotalTokensEst).toBe(tokensS1 + tokensU1);
  expect(first.prefixTotalTokensEst).toBeGreaterThan(50);
  expect(first.systemChanged).toBe(false);
  expect(first.toolsChanged).toBe(false);

  expect(second.prefixTotalTokensEst).toBe(tokensS1 + tokensU1 + tokensA1 + tokensS2 + tokensU2);
  expect(second.systemChanged).toBe(true);
  expect(second.toolsChanged).toBe(true);
  expect(second.prefixCommonTokensEst).toBe(first.prefixTotalTokensEst);

  expect(third.prefixTotalTokensEst).toBe(
    tokensS1 + tokensU1 + tokensA1 + tokensS2 + tokensU2 + tokensA2 + tokensS3 + tokensU3,
  );
  expect(third.systemChanged).toBe(true);
  expect(third.toolsChanged).toBe(true);
  expect(third.prefixCommonTokensEst).toBe(second.prefixTotalTokensEst);

  expect(fourth.prefixTotalTokensEst).toBe(
    tokensS1
      + tokensU1
      + tokensA1
      + tokensS2
      + tokensU2
      + tokensA2
      + tokensS3
      + tokensU3
      + tokensA3
      + tokensU4,
  );
  expect(fourth.systemChanged).toBe(false);
  expect(fourth.toolsChanged).toBe(false);
  expect(fourth.prefixCommonTokensEst).toBe(third.prefixTotalTokensEst);

  for (const receipt of summary.receipts) {
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("Always run");
    expect(serialized).not.toContain("tool schema padding");
    expect(serialized).not.toContain("preamble");
  }
}, 30_000);

test("includes compaction systemMessage sections in tokens and its toolsAdded in toolsSignature", async () => {
  const compactRules =
    "Post-compaction continuation rules with enough detail to measure in local tokens.";
  const compactTool = {
    name: "compact-only-tool",
    description: "Declared only in compaction systemMessage snapshot",
    parameters: { type: "object" },
  };
  const summaryBody = "Summary of compacted early history.";
  const keptUser = "Kept anchor message after compaction";
  const postUser = "Post compaction user question";
  const postAnswer = "Post compaction answer";

  const baseEntries: Entry[] = [
    systemMessageEntry("s0", null, "Initial pre-compaction system prompt", 100),
    userMessageEntry("u1", "s0", "Compacted away user text", 200),
    userMessageEntry("u_keep", "u1", keptUser, 300),
    {
      ...baseEntry("c1", "u_keep", "compaction", "2026-11-29T00:00:02.500Z"),
      summary: summaryBody,
      firstKeptEntryId: "u_keep",
      tokensBefore: 5000,
      systemMessage: {
        role: "system",
        content: "",
        sections: { compactRules },
        toolsAdded: [compactTool],
        timestamp: 2500,
      },
    },
    userMessageEntry("u3", "c1", postUser, 3000),
    assistantMessageEntry("a_post", "u3", [{ type: "text", text: postAnswer }], 5000, "stop"),
  ];
  writeEntries("--proj", "comp-sections.jsonl", "pi-comp-sections", [
    ...baseEntries,
    sectionsSystemEntry(
      "s_after",
      "a_post",
      { toolsRemoved: [{ name: "compact-only-tool" }] },
      5500,
    ),
    userMessageEntry("u4", "s_after", "Question after tool removal", 5600),
    assistantMessageEntry(
      "a_post2",
      "u4",
      [{ type: "text", text: "Second post answer" }],
      7000,
      "stop",
    ),
  ]);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(2);
  const [first, second] = summary.receipts;
  if (!first || !second) throw new Error("expected two receipts");

  const expectedFirstTotal =
    textMessageTokens("system", compactRules)
    + textMessageTokens("user", `${COMPACTION_WRAP_PREFIX}${summaryBody}${COMPACTION_WRAP_SUFFIX}`)
    + textMessageTokens("user", keptUser)
    + textMessageTokens("user", postUser);

  expect(first.prefixTotalTokensEst).toBe(expectedFirstTotal);
  expect(first.toolsChanged).toBe(false);
  expect(second.toolsChanged).toBe(true);
  expect(second.prefixCommonTokensEst).toBe(first.prefixTotalTokensEst);
}, 30_000);

test("maps bashExecution turns, skips excludeFromContext, and honors context_edit role rules", async () => {
  const secretDirFile = join(directory, "full-secret.out");
  const bash1Text = "Ran `ls -la`\n```\na.txt\nb.txt\n```";
  const bash2Text = `Ran \`false\`\n(no output)\n\nCommand exited with code 2\n\n[Output truncated. Full output: ${secretDirFile}]`;
  const bash3Text =
    "Ran `sleep 5`\n```\npartial\n```\n\n(command cancelled)"
    + "\n\n[Output truncated. Could not save the full output: disk full]";
  const userText = "Please interpret the command outputs.";
  const firstAnswer = "The commands listed files and failed.";
  const secondUser = "Follow-up question after edits.";
  const secondAnswer = "Second answer after edits";

  const entries: Entry[] = [
    systemMessageEntry("s", null, "System prompt.", 100),
    bashExecutionEntry(
      "b1",
      "s",
      {
        command: "ls -la",
        output: "a.txt\nb.txt",
        exitCode: 0,
        cancelled: false,
        truncated: false,
      },
      150,
    ),
    bashExecutionEntry(
      "b_excl",
      "b1",
      {
        command: "secret-cmd",
        output: "SECRET_EXCLUDED_OUTPUT",
        excludeFromContext: true,
        exitCode: 0,
      },
      200,
    ),
    bashExecutionEntry(
      "b2",
      "b_excl",
      {
        command: "false",
        output: "",
        exitCode: 2,
        cancelled: false,
        truncated: true,
        fullOutputPath: secretDirFile,
      },
      250,
    ),
    bashExecutionEntry(
      "b3",
      "b2",
      {
        command: "sleep 5",
        output: "partial",
        cancelled: true,
        exitCode: null,
        truncated: true,
        fullOutputError: "disk full",
      },
      275,
    ),
    userMessageEntry("u1", "b3", userText, 300),
    assistantMessageEntry("a1", "u1", [{ type: "text", text: firstAnswer }], 1000, "stop"),
    {
      ...baseEntry("ce1", "a1", "context_edit", "2026-11-29T00:00:01.500Z"),
      targetId: "b1",
      replacement: { content: "ATTEMPTED_BASH_REPLACEMENT" },
    },
    {
      ...baseEntry("ce2", "ce1", "context_edit", "2026-11-29T00:00:01.600Z"),
      targetId: "b2",
      replacement: null,
    },
    userMessageEntry("u2", "ce2", secondUser, 2000),
    assistantMessageEntry("a2", "u2", [{ type: "text", text: secondAnswer }], 3000, "stop"),
  ];
  writeEntries("--proj", "bash.jsonl", "pi-bash", entries);

  const summary = await runHarvestSessions(directory);
  expect(summary.filesSkipped).toEqual([]);
  expect(summary.receipts).toHaveLength(2);
  const [first, second] = summary.receipts;
  if (!first || !second) throw new Error("expected two receipts");

  const tokensS = textMessageTokens("system", "System prompt.");
  const tokensB1 = textMessageTokens("user", bash1Text);
  const tokensB2 = textMessageTokens("user", bash2Text);
  const tokensB3 = textMessageTokens("user", bash3Text);
  const tokensU1 = textMessageTokens("user", userText);
  const tokensA1 = textMessageTokens("assistant", firstAnswer);
  const tokensU2 = textMessageTokens("user", secondUser);

  expect(first.prefixTotalTokensEst).toBe(tokensS + tokensB1 + tokensB2 + tokensB3 + tokensU1);
  expect(second.prefixTotalTokensEst).toBe(
    tokensS + tokensB1 + tokensB3 + tokensU1 + tokensA1 + tokensU2,
  );
  expect(second.prefixCommonTokensEst).toBe(tokensS + tokensB1);

  for (const receipt of summary.receipts) {
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("SECRET_EXCLUDED_OUTPUT");
    expect(serialized).not.toContain("full-secret.out");
    expect(serialized).not.toContain("ATTEMPTED_BASH_REPLACEMENT");
    expect(serialized).not.toContain("ls -la");
  }
}, 30_000);

test("terminates parentId cycles and missing parents and handles edge firstKeptEntryId targets", async () => {
  const cycleFile = writeEntries("--proj", "cycle.jsonl", "pi-cycle", [
    userMessageEntry("u_c", null, "Cycle root user", 100),
    assistantMessageEntry("a_c1", "u_c", [{ type: "text", text: "Cycle first" }], 1000, "stop"),
    assistantMessageEntry(
      "a_self",
      "a_self",
      [{ type: "text", text: "Self parent" }],
      2000,
      "stop",
    ),
  ]);
  const cycleResult = await Effect.runPromise(
    harvestPiFile(cycleFile).pipe(Effect.provide(services)),
  );
  expect(cycleResult.receipts).toHaveLength(1);
  expect(cycleResult.receipts[0]?.endedAtMs).toBe(2000);
  expect(cycleResult.receipts[0]?.prefixTotalTokensEst).toBe(0);
  expect(cycleResult.stepsSkipped).toBe(1);

  const orphanFile = writeEntries("--proj", "orphan.jsonl", "pi-orphan", [
    assistantMessageEntry("a_prev", null, [{ type: "text", text: "Off path" }], 1000, "stop"),
    assistantMessageEntry(
      "a_orph",
      "missing-parent-id",
      [{ type: "text", text: "Orphan" }],
      2000,
      "stop",
    ),
  ]);
  const orphanResult = await Effect.runPromise(
    harvestPiFile(orphanFile).pipe(Effect.provide(services)),
  );
  expect(orphanResult.receipts).toHaveLength(1);
  expect(orphanResult.receipts[0]?.endedAtMs).toBe(2000);
  expect(orphanResult.receipts[0]?.prefixTotalTokensEst).toBe(0);
  expect(orphanResult.stepsSkipped).toBe(1);

  const compactionEntries = (firstKeptEntryId: string, slug: string): string =>
    writeEntries("--proj", `${slug}.jsonl`, `pi-${slug}`, [
      systemMessageEntry("s0", null, "Initial system", 100),
      systemMessageEntry("sys_keep", "s0", "Middle system prompt", 150),
      userMessageEntry("u_after", "sys_keep", "Kept after system target", 200),
      {
        ...baseEntry("c1", "u_after", "compaction", "2026-11-29T00:00:02.500Z"),
        summary: "Edge compaction summary",
        firstKeptEntryId,
        tokensBefore: 4000,
        systemMessage: {
          role: "system",
          content: "Post compaction sys",
          timestamp: 2500,
        },
      },
      userMessageEntry("u_end", "c1", "After compaction", 3000),
      assistantMessageEntry("a_end", "u_end", [{ type: "text", text: "Done" }], 5000, "stop"),
    ]);

  const systemTarget = await Effect.runPromise(
    harvestPiFile(compactionEntries("sys_keep", "comp-sys-target")).pipe(Effect.provide(services)),
  );
  const baseTokens =
    textMessageTokens("system", "Post compaction sys")
    + textMessageTokens(
      "user",
      `${COMPACTION_WRAP_PREFIX}Edge compaction summary${COMPACTION_WRAP_SUFFIX}`,
    )
    + textMessageTokens("user", "After compaction");
  expect(systemTarget.receipts).toHaveLength(1);
  expect(systemTarget.receipts[0]?.prefixTotalTokensEst).toBe(
    baseTokens + textMessageTokens("user", "Kept after system target"),
  );

  const missingTarget = await Effect.runPromise(
    harvestPiFile(compactionEntries("nonexistent-id", "comp-missing-target")).pipe(
      Effect.provide(services),
    ),
  );
  expect(missingTarget.receipts).toHaveLength(1);
  expect(missingTarget.receipts[0]?.prefixTotalTokensEst).toBe(baseTokens);
}, 30_000);
