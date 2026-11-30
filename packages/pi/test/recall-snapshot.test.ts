import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  buildPiSnapshot,
  cleanPiMessage,
  piSnapshotNeedsWrite,
  readPiSnapshot,
  recallFromPiSnapshot,
  rememberPiSnapshot,
  resolvePiRecallSelections,
  searchPiSnapshot,
  writePiSnapshot,
} from "../src/recall-snapshot.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-snapshot-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function piConversation(): unknown[] {
  return [
    { role: "user", content: "how does login work?", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check." },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "login.ts" } },
      ],
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "export function login() {}" }],
      isError: false,
      timestamp: 3,
    },
  ];
}

describe("cleanPiMessage", () => {
  test("projects user, assistant, and toolResult messages", () => {
    const envelope = buildPiSnapshot(piConversation());
    expect(envelope.count).toBe(3);
    expect(envelope.messages.map(message => message.role)).toEqual(["user", "assistant", "tool"]);
    const tool = envelope.messages[2];
    expect(tool?.id).toBe("call-1");
    // lastID tracks the trailing tool result for the growth guard
    expect(envelope.lastID).toBe("call-1");
  });

  test("drops empty content and non-messages", () => {
    expect(cleanPiMessage({ role: "user", content: "" })).toBe(null);
    expect(cleanPiMessage({ role: "assistant", content: [] })).toBe(null);
    expect(cleanPiMessage({ role: "toolResult", content: [], isError: false })).toBe(null);
    expect(cleanPiMessage(null)).toBe(null);
    expect(cleanPiMessage({ role: "system", content: "x" })).toBe(null);
  });

  test("keeps thinking as reasoning and images as media labels", () => {
    const kept = cleanPiMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "toolCall", id: "c", name: "ls", arguments: {} },
      ],
    });
    expect(kept?.content).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "tool-call", id: "c", name: "ls", input: {} },
    ]);
    const user = cleanPiMessage({
      role: "user",
      content: [{ type: "image" }, { type: "text", text: "see?" }],
    });
    expect(user?.content).toEqual([
      { type: "media", mediaType: "image" },
      { type: "text", text: "see?" },
    ]);
  });
});

describe("snapshot persistence", () => {
  test("write/read round-trips and growth guard skips unchanged turns", async () => {
    const messages = piConversation();
    const first = await rememberPiSnapshot(dir, "s1", messages, "t0", null);
    expect(first.wrote).toBe(true);
    const second = await rememberPiSnapshot(dir, "s1", messages, "t1", first.seen);
    expect(second.wrote).toBe(false);
    const read = await readPiSnapshot(dir, "s1");
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value?.count).toBe(3);
    expect(piSnapshotNeedsWrite(first.seen, { version: 1, count: 4 })).toBe(true);
  });

  test("missing snapshot reads as null", async () => {
    const read = await readPiSnapshot(dir, "nope");
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value).toBe(null);
  });

  test("writePiSnapshot round-trips through files", async () => {
    const written = await writePiSnapshot(dir, "s2", piConversation(), "t0");
    expect(written.ok).toBe(true);
    const read = await readPiSnapshot(dir, "s2");
    expect(read.ok && read.value?.count).toBe(3);
  });
});

describe("recall and search", () => {
  test("seq recall restores the tool output verbatim", async () => {
    await writePiSnapshot(dir, "s1", piConversation(), "t0");
    const read = await readPiSnapshot(dir, "s1");
    expect(read.ok).toBe(true);
    if (!read.ok || read.value === null) return;
    const resolved = resolvePiRecallSelections(read.value.messages, "seq", "3");
    expect(resolved.errors).toEqual([]);
    const recalled = recallFromPiSnapshot(read.value.messages, resolved.selections);
    expect(recalled.text).toContain("export function login() {}");
  });

  test("result reference resolves a tool-result seq, rejects others", async () => {
    await writePiSnapshot(dir, "s1", piConversation(), "t0");
    const read = await readPiSnapshot(dir, "s1");
    expect(read.ok).toBe(true);
    if (!read.ok || read.value === null) return;
    expect(resolvePiRecallSelections(read.value.messages, "result", "3").errors).toEqual([]);
    expect(
      resolvePiRecallSelections(read.value.messages, "result", "1").errors.length,
    ).toBeGreaterThan(0);
  });

  test("search finds hits with seq pointers recall can restore", async () => {
    await writePiSnapshot(dir, "s1", piConversation(), "t0");
    const read = await readPiSnapshot(dir, "s1");
    expect(read.ok).toBe(true);
    if (!read.ok || read.value === null) return;
    const found = searchPiSnapshot(read.value.messages, "login");
    expect(found.totalMatches).toBeGreaterThan(0);
    expect(found.text).toContain("(seq ");
  });
});

describe("post-cut checkpoint alignment", () => {
  const SUMMARY_WITH_TAGS = [
    "summary of earlier work",
    "<compacted-checkpoint>",
    "framed content",
    "</compacted-checkpoint>",
  ].join("\n");

  test("cleanPiMessage keeps the host compaction summary as user text", () => {
    expect(
      cleanPiMessage({ role: "compactionSummary", summary: SUMMARY_WITH_TAGS, tokensBefore: 5 }),
    ).toEqual({
      role: "user",
      content: [{ type: "text", text: SUMMARY_WITH_TAGS }],
    });
    expect(cleanPiMessage({ role: "compactionSummary", summary: "" })).toBeNull();
  });

  test("snapshot seqs follow the compiler rule with the checkpoint first", async () => {
    const { toPiSnapshotEvents } = await import("../src/recall-snapshot.ts");
    const events = toPiSnapshotEvents([
      { role: "user", content: [{ type: "text", text: SUMMARY_WITH_TAGS }] },
      { role: "user", content: [{ type: "text", text: "after the cut" }] },
    ]);
    expect(events.map(event => event.seq)).toEqual([1, 2]);
    expect(events[0]?.type).toBe("user/message");
    expect(events[0]?.data.source).toEqual({ kind: "compact-checkpoint" });
    expect(events[1]?.data.source).toBeUndefined();
  });

  test("skipped messages consume no seq, matching toCompactionNodes", async () => {
    const { toPiSnapshotEvents } = await import("../src/recall-snapshot.ts");
    const { toPiCompactionNodes } = await import("../src/compaction-compiler.ts");
    const cleaned = [
      { role: "user", content: [] },
      { role: "user", content: [{ type: "text", text: "kept" }] },
    ];
    expect(toPiSnapshotEvents(cleaned).map(event => event.seq)).toEqual([1]);
    expect(
      toPiCompactionNodes([
        { role: "user", content: [] },
        { role: "user", content: "kept" },
      ]).map(node => node.seq),
    ).toEqual([1]);
  });
});
