import { describe, expect, test } from "vitest";
import {
  DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
  parsePiContextManagementBlock,
} from "../src/context-config.ts";
import { buildPiTrimNotices, planPiTrim } from "../src/context-trim.ts";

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
      toolResult("a", `old ${"x".repeat(3_000)}`),
      toolResult("b", `middle ${"y".repeat(3_000)}`),
      toolResult("c", `recent ${"z".repeat(3_000)}`),
    ];
    const { requests } = planPiTrim(messages, 1);
    expect(requests.map(request => request.key)).toEqual(["pi:a:output", "pi:b:output"]);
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
    const { requests } = planPiTrim(
      [toolResult("a", "o".repeat(3_000)), toolResult("b", "n".repeat(3_000))],
      0,
    );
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
    expect(parsePiContextManagementBlock({ keepRecentTurns: -1 }).ok).toBe(false);
  });

  test("a stale mode key is ignored as an unknown key", () => {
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
        keepRecentTurns: 2,
      },
    });
    expect("mode" in (parsed.ok ? parsed.value : {})).toBe(false);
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

test("store keys are position-independent when message indices shift", () => {
  const first = planPiTrim(
    [toolResult("a", "a".repeat(3_000)), toolResult("b", "b".repeat(3_000))],
    0,
  );
  const shifted = planPiTrim(
    [
      toolResult("c", "c".repeat(3_000)),
      toolResult("a", "a".repeat(3_000)),
      toolResult("b", "b".repeat(3_000)),
    ],
    0,
  );
  expect(first.requests.map(request => request.key)).toEqual(["pi:a:output", "pi:b:output"]);
  expect(shifted.requests.map(request => request.key)).toEqual([
    "pi:c:output",
    "pi:a:output",
    "pi:b:output",
  ]);
  const aFirst = first.requests.find(request => request.key === "pi:a:output");
  const aShifted = shifted.requests.find(request => request.key === "pi:a:output");
  expect(aFirst?.messageIndex).toBe(0);
  expect(aShifted?.messageIndex).toBe(1);
});

describe("planPiTrim coexistence size floor and tuck locator skip", () => {
  test("skips tiny outputs under { words: 128, chars: 1024 } and results carrying tuck_recall locators", () => {
    const big = "b".repeat(4_000);
    const shortWords = Array.from({ length: 100 }, (_, index) => `w${index}`).join(" ");
    expect(shortWords.length).toBeLessThan(1024); // under both 128-word and 1024-char floors
    const messages = [
      toolResult(
        "loc",
        `head [pi-tuck: characters 10-2000 of 3000 are not shown, to fit the context window; read them with tuck_recall {"entryId":"e1","offset":10}, up to 12000 characters a call] ${"z".repeat(4_000)}`,
      ),
      toolResult(
        "locOnly",
        `[pi-tuck: characters 10-2000 of 3000 omitted; source {"entryId":"e1","offset":10}] ${"q".repeat(4_000)}`,
      ),
      toolResult("tiny", "small output"),
      toolResult("shortwords", shortWords),
      toolResult("older", big),
      toolResult("keep", `protected trailing ${big}`),
    ];
    // keepRecentTurns: 1 applies AFTER filtering: candidates are indices 4 and 5,
    // so only older (index 4) is trimmed and keep (index 5) is protected.
    const oneKept = planPiTrim(messages, 1).requests.map(request => request.key);
    expect(oneKept).toEqual(["pi:older:output"]);

    const noneKept = planPiTrim(messages, 0).requests.map(request => request.key);
    expect(noneKept).toEqual(["pi:older:output", "pi:keep:output"]);
  });

  test("skips below-word-floor outputs under char limit and trims word-heavy outputs above it", () => {
    const below = Array.from({ length: 100 }, (_, index) => `w${index}`).join(" ");
    const above = Array.from({ length: 140 }, (_, index) => `w${index}`).join(" ");
    expect(below.length).toBeLessThan(1024);
    expect(above.length).toBeLessThan(1024);
    expect(planPiTrim([toolResult("w", below)], 0).requests).toEqual([]);
    expect(planPiTrim([toolResult("w", above)], 0).requests).toHaveLength(1);
  });
});

test("plain prose mentioning tuck_recall without pi-tuck clip marker is still trimmed", () => {
  const prose = `The helper function ${"tuck_recall and source"} is described in docs. ${"z".repeat(4_000)}`;
  expect(planPiTrim([toolResult("doc", prose)], 0).requests).toHaveLength(1);
});
