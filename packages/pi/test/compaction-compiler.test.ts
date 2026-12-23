import { describe, expect, it } from "vitest";

import { toPiCompactionNodes, toPiCompilerNode } from "../src/compaction-compiler.ts";

function userMessage(text: string): unknown {
  return { role: "user", content: text, timestamp: 1 };
}

function assistantMessage(content: unknown[]): unknown {
  return { role: "assistant", content, timestamp: 1 };
}

function toolResultMessage(text: string): unknown {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  };
}

describe("toPiCompilerNode", () => {
  it("maps a string user message to a text node", () => {
    const node = toPiCompilerNode(userMessage("hello"), 1);
    expect(node).toEqual({
      seq: 1,
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    });
  });

  it("maps assistant thinking to reasoning and toolCall to tool-call", () => {
    const node = toPiCompilerNode(
      assistantMessage([
        { type: "thinking", thinking: "hmm" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
      ]),
      2,
    );
    expect(node?.message.role).toBe("assistant");
    expect(node?.message.content).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "tool-call", id: "c1", name: "read", arguments: '{"path":"a"}' },
    ]);
  });

  it("projects a toolResult to a tool node carrying the call id", () => {
    const node = toPiCompilerNode(toolResultMessage("file contents"), 3);
    expect(node).toEqual({
      seq: 3,
      message: {
        role: "tool",
        content: [{ type: "text", text: "file contents" }],
        toolCallId: "call-1",
      },
    });
  });

  it("skips system, compactionSummary, and malformed messages", () => {
    expect(toPiCompilerNode({ role: "system", content: "x" }, 1)).toBeNull();
    expect(toPiCompilerNode({ role: "compactionSummary", summary: "old" }, 1)).toBeNull();
    expect(toPiCompilerNode({ role: "user" }, 1)).toBeNull();
    expect(toPiCompilerNode(null, 1)).toBeNull();
  });

  it("drops empty text parts and parts with a missing type", () => {
    expect(toPiCompilerNode(assistantMessage([{ type: "text", text: "" }]), 1)).toBeNull();
    expect(toPiCompilerNode(assistantMessage([{ text: "x" }]), 1)).toBeNull();
    expect(toPiCompilerNode(assistantMessage([{ type: "text", text: "kept" }]), 1)).toEqual({
      seq: 1,
      message: { role: "assistant", content: [{ type: "text", text: "kept" }] },
    });
  });

  it("drops a cleaned tool message whose result wrapper is empty", () => {
    expect(
      toPiCompilerNode({ role: "tool", content: [{ type: "tool-result", id: "", result: [] }] }, 1),
    ).toBeNull();
  });

  it("shares stringify and result-projection semantics with recall and core", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const node = toPiCompilerNode(
      assistantMessage([{ type: "toolCall", id: "c1", name: "run", arguments: circular }]),
      1,
    );
    // stringifyPiInput (shared with recall-snapshot): unserializable falls
    // back to String(input), not "".
    expect(node?.message.content).toEqual([
      { type: "tool-call", id: "c1", name: "run", arguments: "[object Object]" },
    ]);
    // projectToolResultText (core): nothing silently vanishes — a part with
    // no type renders as a label, same as core's own unknown-part rule.
    const malformedResult = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ nope: true }],
      isError: false,
      timestamp: 1,
    };
    expect(toPiCompilerNode(malformedResult, 1)?.message.content).toEqual([
      { type: "text", text: "[undefined]" },
    ]);
  });
});

describe("toPiCompactionNodes", () => {
  it("assigns durable 1-based seqs and skips unmapped messages", () => {
    const nodes = toPiCompactionNodes([
      { role: "system", content: "prompt" },
      userMessage("a"),
      toolResultMessage("b"),
    ]);
    expect(nodes.map(node => node.seq)).toEqual([1, 2]);
  });
});
