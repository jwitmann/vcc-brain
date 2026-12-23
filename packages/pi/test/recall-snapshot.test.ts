import { describe, expect, test } from "vitest";

import { buildPiRecallSpace } from "../src/checkpoint-map.ts";
import {
  cleanPiMessage,
  type PiCleanedMessage,
  type PiPlacedMessage,
  recallFromPlacedPiSnapshot,
  resolvePiPlacedSelections,
  searchPlacedPiSnapshot,
  toPlacedPiSnapshotEvents,
} from "../src/recall-snapshot.ts";

function placedConversation(): PiPlacedMessage[] {
  return cleanedConversation().map((cleaned, index) => ({
    seq: index + 1,
    cleaned,
    checkpoint: false,
  }));
}

function cleanedConversation(): PiCleanedMessage[] {
  const conversation: unknown[] = [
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
  return conversation.map(message => cleanPiMessage(message)).filter(message => message !== null);
}

describe("cleanPiMessage", () => {
  test("projects user, assistant, and toolResult messages", () => {
    const messages = cleanedConversation();
    expect(messages.map(message => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(messages[2]?.id).toBe("call-1");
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

describe("recall and search", () => {
  test("seq recall restores the tool output verbatim", () => {
    const space = placedConversation();
    const resolved = resolvePiPlacedSelections(space, "seq", "3");
    expect(resolved.errors).toEqual([]);
    const recalled = recallFromPlacedPiSnapshot(space, resolved.selections, null, null);
    expect(recalled.text).toContain("export function login() {}");
  });

  test("result reference resolves a tool-result seq, rejects others", () => {
    const space = placedConversation();
    expect(resolvePiPlacedSelections(space, "result", "3").errors).toEqual([]);
    expect(resolvePiPlacedSelections(space, "result", "1").errors.length).toBeGreaterThan(0);
  });

  test("search finds hits with seq pointers recall can restore", () => {
    const space = placedConversation();
    const found = searchPlacedPiSnapshot(space, "login", null, null);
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

  test("placed space tag-paired checkpoint flag emits checkpoint event source", () => {
    const cleanedFirst = cleanPiMessage({
      role: "user",
      content: [{ type: "text", text: SUMMARY_WITH_TAGS }],
    });
    const cleanedSecond = cleanPiMessage({
      role: "user",
      content: [{ type: "text", text: "after the cut" }],
    });
    if (cleanedFirst === null || cleanedSecond === null) {
      throw new Error("expected non-null cleaned messages");
    }
    const space: PiPlacedMessage[] = [
      { seq: 1, cleaned: cleanedFirst, checkpoint: true },
      { seq: 2, cleaned: cleanedSecond, checkpoint: false },
    ];
    const events = toPlacedPiSnapshotEvents(space);
    expect(events.map(event => event.seq)).toEqual([1, 2]);
    expect(events[0]?.type).toBe("user/message");
    expect(events[0]?.data.source).toEqual({ kind: "compact-checkpoint" });
    expect(events[1]?.data.source).toBeUndefined();
  });

  test("branch-walk space skips empty messages without consuming seqs", () => {
    const branch = [
      { type: "message", id: "e1", message: { role: "user", content: "" } },
      { type: "message", id: "e2", message: { role: "user", content: "kept" } },
    ];
    const space = buildPiRecallSpace({ getBranch: () => branch, getEntry: () => null }, null);
    expect(space.map(item => item.seq)).toEqual([1]);
    expect(space[0]?.cleaned.content).toEqual([{ type: "text", text: "kept" }]);
  });
});
