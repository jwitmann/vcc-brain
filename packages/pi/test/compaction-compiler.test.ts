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

describe("compilePiCompaction", () => {
  // Success-case inputs must beat the framing overhead (header + recall
  // guide): the tool result carries a realistic bulky log that excerpts
  // down, which is exactly when compilation shrinks.
  const bulkyLog = " INFO build src/module/file.ts:123 ok\n".repeat(120);
  const messages = [
    userMessage("summarize the build output"),
    toolResultMessage(bulkyLog),
  ] as readonly unknown[];

  it("compiles a framed checkpoint smaller than the discarded range", () => {
    const compiled = compilePiCompaction(messages, undefined, resolvePiCompilerConfig(null));
    if (compiled === undefined) throw new Error("expected a checkpoint");
    expect(compiled.summary).toContain("[vcc-compaction");
    expect(compiled.summary).toContain("2 messages");
    expect(compiled.summaryTokens).toBeLessThan(10_000);
  });

  it("re-enters a previous summary as a compact-checkpoint node", () => {
    const compiled = compilePiCompaction(messages, "old summary", resolvePiCompilerConfig(null));
    if (compiled === undefined) throw new Error("expected a checkpoint");
    expect(compiled.summary).toContain("[vcc-compaction");
    expect(compiled.summary).toContain("3 messages");
    expect(compiled.summary).toContain("old summary");
  });

  it("abstains when the checkpoint is not smaller than the discarded range (H6)", () => {
    // A tiny summarized range can never beat the framing overhead, no
    // matter how large the kept tail is: the budget is the discarded
    // range itself, never whole-context tokens.
    const tiny = [userMessage("do the thing"), toolResultMessage("done")] as readonly unknown[];
    expect(compilePiCompaction(tiny, undefined, resolvePiCompilerConfig(null))).toBeUndefined();
  });

  it("abstains when there is nothing to compile", () => {
    expect(compilePiCompaction([], undefined, resolvePiCompilerConfig(null))).toBeUndefined();
  });

  it("abstains when compilation yields zero entries", () => {
    const reasoningOnly = [
      assistantMessage([{ type: "thinking", thinking: "hmm" }]),
    ] as readonly unknown[];
    expect(
      compilePiCompaction(reasoningOnly, undefined, resolvePiCompilerConfig(null)),
    ).toBeUndefined();
  });

  it("recall guide disambiguates current vs other sessions", () => {
    const config = resolvePiCompilerConfig(null);
    expect(config.framing.recallGuide).toContain("vcc-brain-recall");
    expect(config.framing.recallGuide).toContain("vcc-brain-read_omitted");
    expect(config.framing.recallGuide).toContain("vcc-brain-recall-session");
    expect(config.framing.recallGuide).toContain("OTHER sessions only");
    expect(config.framing.recallGuide).toContain("never invent an execute/search workaround");
  });
});
