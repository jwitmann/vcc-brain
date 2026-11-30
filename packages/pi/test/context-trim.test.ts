import { describe, expect, test } from "vitest";

import { buildPiTrimNotices, planPiTrim } from "../src/context-trim.ts";
import {
  DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
  parsePiContextManagementBlock,
} from "../src/context-config.ts";

function toolResult(toolCallId: string, text: string, extra?: Record<string, unknown>) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
    ...extra,
  };
}

describe("planPiTrim", () => {
  test("keeps the trailing window intact and trims older tool results", () => {
    const messages = [
      toolResult("a", "old output"),
      toolResult("b", "middle output"),
      toolResult("c", "recent output"),
    ];
    const { requests } = planPiTrim(messages, 1);
    expect(requests.map(request => request.key)).toEqual(["pi:a:0", "pi:b:1"]);
    expect(requests[0]?.tokens).toBeGreaterThan(0);
  });

  test("never touches error results, non-toolResult roles, or empty outputs", () => {
    const messages = [
      toolResult("bad", "boom", { isError: true }),
      { role: "user", content: "hello" },
      { role: "assistant", content: "thinking" },
      toolResult("empty", ""),
    ];
    expect(planPiTrim(messages, 0).requests).toEqual([]);
  });

  test("skips results without a usable toolCallId", () => {
    const messages = [{ role: "toolResult", content: "orphan output", isError: false }];
    expect(planPiTrim(messages, 0).requests).toEqual([]);
  });

  test("keep window larger than the candidate set trims nothing", () => {
    const messages = [toolResult("a", "output")];
    expect(planPiTrim(messages, 5).requests).toEqual([]);
  });

  test("buildPiTrimNotices drops requests the store rejected", () => {
    const { requests } = planPiTrim([toolResult("a", "old"), toolResult("b", "new")], 0);
    const ids = new Map([[requests[0]?.key ?? "", "omitted-001"]]);
    const { replacements } = buildPiTrimNotices(requests, ids);
    expect(replacements).toHaveLength(1);
    expect(replacements[0]?.messageIndex).toBe(0);
    expect(replacements[0]?.contentID).toBe("omitted-001");
    expect(replacements[0]?.notice).toContain("omitted-001");
  });
});

describe("parsePiContextManagementBlock", () => {
  test("absent block resolves to the disabled default", () => {
    expect(parsePiContextManagementBlock(undefined)).toEqual({
      ok: true,
      value: DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
    });
    expect(parsePiContextManagementBlock(null)).toEqual({
      ok: true,
      value: DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
    });
  });

  test("wrong types fail loud instead of silently falling back", () => {
    expect(parsePiContextManagementBlock({ enabled: "yes" }).ok).toBe(false);
    expect(parsePiContextManagementBlock({ mode: "everything" }).ok).toBe(false);
    expect(parsePiContextManagementBlock({ keepRecentTurns: -1 }).ok).toBe(false);
  });

  test("accepts a well-formed block", () => {
    const parsed = parsePiContextManagementBlock({
      enabled: true,
      mode: "vcc",
      keepRecentTurns: 2,
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        ...DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        mode: "vcc",
        keepRecentTurns: 2,
      },
    });
  });

  test("wrong-typed trigger options fail loud", () => {
    expect(parsePiContextManagementBlock({ ratio: "high" }).ok).toBe(false);
    expect(parsePiContextManagementBlock({ hardCapTokens: -1 }).ok).toBe(false);
    expect(parsePiContextManagementBlock({ compactOnComplete: "yes" }).ok).toBe(false);
    expect(parsePiContextManagementBlock({ compactFloorTokens: Number.NaN }).ok).toBe(false);
  });

  test("accepts trigger overrides", () => {
    const parsed = parsePiContextManagementBlock({ ratio: 0.5, hardCapTokens: 1000 });
    expect(parsed).toEqual({
      ok: true,
      value: { ...DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG, ratio: 0.5, hardCapTokens: 1000 },
    });
  });
});
