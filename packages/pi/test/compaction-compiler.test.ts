import { describe, expect, it } from "vitest";

import {
  compilePiCompaction,
  resolvePiCompilerConfig,
  toPiCompilerNode,
  toPiCompactionNodes,
} from "../src/compaction-compiler.ts";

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

describe("compilePiCompaction", () => {
  const messages = [userMessage("do the thing"), toolResultMessage("done")] as readonly unknown[];

  it("compiles a framed checkpoint smaller than the request", () => {
    const compiled = compilePiCompaction(messages, undefined, resolvePiCompilerConfig(), 10_000);
    expect(compiled).toBeDefined();
    expect(compiled?.summary).toContain("[vcc-compaction");
    expect(compiled?.summaryTokens ?? 10_000).toBeLessThan(10_000);
  });

  it("re-enters a previous summary as a compact-checkpoint node", () => {
    const compiled = compilePiCompaction(
      messages,
      "old summary",
      resolvePiCompilerConfig(),
      10_000,
    );
    expect(compiled).toBeDefined();
    expect(compiled?.summary).toContain("old summary");
  });

  it("abstains when the checkpoint is not smaller than the request", () => {
    expect(compilePiCompaction(messages, undefined, resolvePiCompilerConfig(), 1)).toBeUndefined();
  });

  it("abstains when there is nothing to compile", () => {
    expect(compilePiCompaction([], undefined, resolvePiCompilerConfig(), 10_000)).toBeUndefined();
  });
});
