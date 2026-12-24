import { expect, test } from "vitest";
import {
  anchorEstimator,
  countRequestMessagesTokens,
  countSystemTokens,
  countTextTokens,
  EMPTY_ESTIMATOR,
  ESTIMATOR_SCALE_MAX,
  ESTIMATOR_SCALE_MIN,
  estimateContextTokens,
  estimateEntryTokens,
  estimatePostTrimTokens,
  estimateSystemTokens,
  type RequestMessage,
  type StepTokenCounts,
  sanitize,
  scaleTokens,
  truncateTokens,
} from "./tokens.ts";
import { exceedsThresholds } from "./triggers.ts";

const STEP_COUNTS: StepTokenCounts = {
  input: 1200,
  output: 340,
  reasoning: 0,
  cacheRead: 5600,
  cacheWrite: 7800,
};

test("counts tokens for plain text", () => {
  expect(countTextTokens("")).toBe(0);
  expect(countTextTokens("hello world")).toBeGreaterThan(0);
});

test("counts special-token literals as text without throwing", () => {
  expect(countTextTokens("<|endoftext|>")).toBeGreaterThan(1);
  expect(countTextTokens("<|im_start|>")).toBeGreaterThan(1);
  expect(countTextTokens("<|im_end|>")).toBeGreaterThan(1);
  expect(countTextTokens("before <|im_start|>middle<|im_end|> after")).toBeGreaterThan(0);

  const messages: RequestMessage[] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "tool_1",
          name: "shell",
          result: { type: "text", value: "Disallowed special token found: <|endoftext|>" },
        },
      ],
    },
  ];
  expect(countRequestMessagesTokens(messages)).toBeGreaterThan(0);
});

test("counts tokens across request-view part kinds", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "Summarize the report" }] },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "The user wants a summary" },
        { type: "tool-call", id: "toolu_1", name: "read", input: { filePath: "/tmp/a.txt" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "toolu_1",
          name: "read",
          result: { type: "text", value: "file body" },
        },
      ],
    },
  ];

  const total = countRequestMessagesTokens(messages);
  expect(total).toBeGreaterThan(0);

  const withoutReasoning: RequestMessage[] = [
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "toolu_1", name: "read", input: { filePath: "/tmp/a.txt" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "toolu_1",
          name: "read",
          result: { type: "text", value: "file body" },
        },
      ],
    },
  ];
  expect(countRequestMessagesTokens(withoutReasoning)).toBeLessThan(total);
});

test("ignores part kinds it does not understand", () => {
  const messages: RequestMessage[] = [
    {
      role: "user",
      content: [
        { type: "media", mediaType: "image/png", data: "AAAA" },
        null,
        "not-a-part",
        { noType: true },
      ],
    },
  ];
  expect(countRequestMessagesTokens(messages)).toBe(0);
});

test("system prompt tokens accumulate over text parts", () => {
  expect(countSystemTokens([])).toBe(0);
  const single = countSystemTokens([{ type: "text", text: "You are helpful." }]);
  const double = countSystemTokens([
    { type: "text", text: "You are helpful." },
    { type: "text", text: "More guidance." },
  ]);
  expect(single).toBeGreaterThan(0);
  expect(double).toBeGreaterThan(single);
});

test("anchorEstimator stores valid provider/local pair and nulls invalid pairs", () => {
  expect(anchorEstimator(14_600, 10_692)).toEqual({
    providerTotalTokens: 14_600,
    outboundLocalTokens: 10_692,
  });
  expect(anchorEstimator(0, 100)).toEqual({ providerTotalTokens: 0, outboundLocalTokens: 100 });
  const empty = { providerTotalTokens: null, outboundLocalTokens: null };
  expect(anchorEstimator(null, 100)).toEqual(empty);
  expect(anchorEstimator(Number.NaN, 100)).toEqual(empty);
  expect(anchorEstimator(Number.POSITIVE_INFINITY, 100)).toEqual(empty);
  expect(anchorEstimator(-1, 100)).toEqual(empty);
  expect(anchorEstimator(1000, null)).toEqual(empty);
  expect(anchorEstimator(1000, 0)).toEqual(empty);
  expect(anchorEstimator(1000, Number.NaN)).toEqual(empty);
  expect(anchorEstimator(1000, Number.NEGATIVE_INFINITY)).toEqual(empty);
  expect(anchorEstimator(1000, -5)).toEqual(empty);
  expect(EMPTY_ESTIMATOR).toEqual(empty);
});

test("scaleTokens applies provider/local ratio and clamps to named bounds", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "word ".repeat(200) }] },
  ];
  const local = countRequestMessagesTokens(messages);

  expect(scaleTokens(EMPTY_ESTIMATOR, local)).toBe(local);
  expect(scaleTokens(EMPTY_ESTIMATOR, -50)).toBe(0);
  expect(estimateContextTokens(EMPTY_ESTIMATOR, messages)).toBe(local);

  const doubled = anchorEstimator(local * 2, local);
  expect(scaleTokens(doubled, local)).toBe(local * 2);
  expect(estimateContextTokens(doubled, messages)).toBe(local * 2);

  const lowClamp = anchorEstimator(local, local * 10);
  expect(ESTIMATOR_SCALE_MIN).toBe(0.5);
  expect(scaleTokens(lowClamp, local)).toBe(Math.round(local * ESTIMATOR_SCALE_MIN));

  const highClamp = anchorEstimator(local * 20, local);
  expect(ESTIMATOR_SCALE_MAX).toBe(4);
  expect(scaleTokens(highClamp, local)).toBe(Math.round(local * ESTIMATOR_SCALE_MAX));

  // Scaling covers the whole request regardless of message count changes.
  const extra: RequestMessage = {
    role: "user",
    content: [{ type: "text", text: "more words here" }],
  };
  const grown: RequestMessage[] = [...messages, extra];
  expect(estimateContextTokens(doubled, grown)).toBe(
    scaleTokens(doubled, countRequestMessagesTokens(grown)),
  );
});

test("estimatePostTrimTokens scales the local remainder and clamps at zero", () => {
  const estimator = anchorEstimator(30_000, 10_000);
  expect(estimatePostTrimTokens(estimator, 20_000, 6_000)).toBe(scaleTokens(estimator, 14_000));
  expect(estimatePostTrimTokens(estimator, 5_000, 9_000)).toBe(0);
});

test("estimates system tokens from the gap between the first step and first user message", () => {
  const firstUser: RequestMessage = {
    role: "user",
    content: [{ type: "text", text: "a short question" }],
  };
  const estimated = estimateSystemTokens(STEP_COUNTS, firstUser);
  const expected =
    STEP_COUNTS.input
    + STEP_COUNTS.cacheRead
    + STEP_COUNTS.cacheWrite
    - countRequestMessagesTokens([firstUser]);
  expect(estimated).toBe(Math.max(0, expected));

  expect(estimateSystemTokens(STEP_COUNTS, null)).toBe(
    STEP_COUNTS.input + STEP_COUNTS.cacheRead + STEP_COUNTS.cacheWrite,
  );

  const tiny: StepTokenCounts = { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const bigUser: RequestMessage = {
    role: "user",
    content: [{ type: "text", text: "word ".repeat(500) }],
  };
  expect(estimateSystemTokens(tiny, bigUser)).toBe(0);
});

test("scales compacted/shrunk history instead of falling back to unscaled counts", () => {
  const estimator = anchorEstimator(40_000, 20_000);
  const compacted: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "summary of prior work" }] },
    { role: "assistant", content: [{ type: "text", text: "acknowledged" }] },
  ];
  expect(estimateContextTokens(estimator, compacted)).toBe(
    scaleTokens(estimator, countRequestMessagesTokens(compacted)),
  );
});

function exactTokensText(target: number): string {
  const phrase = "lorem ipsum dolor sit amet consectetur adipiscing elit ";
  let text = phrase.repeat(Math.ceil(target / 8));
  while (countTextTokens(text) > target && text.length > 0) {
    text = text.slice(0, Math.max(0, text.length - 6)).trimEnd();
  }
  let guard = 0;
  while (countTextTokens(text) < target && guard < target * 3) {
    text += " z";
    guard += 1;
  }
  return text;
}

test("post-trim step anchor calibrates untrimmed next estimate instead of undercounting", () => {
  // 24-message untrimmed history at exactly 60,132 local tokens.
  const messages: RequestMessage[] = [];
  for (let index = 0; index < 23; index += 1) {
    messages.push({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: exactTokensText(2_500) }],
    });
  }
  const remaining = 60_132 - countRequestMessagesTokens(messages);
  messages.push({
    role: "assistant",
    content: [{ type: "text", text: exactTokensText(remaining) }],
  });
  const untrimmedLocal = countRequestMessagesTokens(messages);
  expect(untrimmedLocal).toBe(60_132);

  // Outbound trimmed view that reached the provider had 10,692 local tokens.
  const outboundLocal = 10_692;
  const estimator = anchorEstimator(11_192, outboundLocal);
  const followUp: RequestMessage = { role: "user", content: [{ type: "text", text: "follow up" }] };
  const next: RequestMessage[] = [...messages, followUp];
  const estimate = scaleTokens(estimator, countRequestMessagesTokens(next));

  // Within 15% of the ~60k untrimmed size (old positional estimate was ~11,192).
  expect(Math.abs(estimate - 63_000) / 60_132).toBeLessThan(0.15);
  expect(exceedsThresholds(estimate, 100_000, { ratio: 0.3, hardCapTokens: 500_000 })).toBe(true);
});

test("fixed-density entry estimate and sanitizer match original oracle vectors", () => {
  expect(estimateEntryTokens("1".repeat(100))).toBe(30);
  expect(sanitize("a\r\n\x1b[31mhi\x00!")).toBe("a\nhi!");
  // Thai uses the 0.6 CJK weight and splits into 10 single-character tokens.
  expect(estimateEntryTokens("สวัสดีครับ")).toBe(10);
  expect(truncateTokens("สวัสดีครับ สวัสดีครับ สวัสดีครับ", 1, null)).toEqual({
    text: "ส...(truncated)",
    truncated: true,
  });
});

test("truncateTokens preserves tokens and provenance ref under dual budgets", () => {
  expect(truncateTokens("one two three four", 2, null)).toEqual({
    text: "one two...(truncated)",
    truncated: true,
  });
  expect(truncateTokens("one two three four", 2, "seq 5")).toEqual({
    text: "one two...(truncated from seq 5)",
    truncated: true,
  });
  expect(truncateTokens(`${"x".repeat(40)}😀${"y".repeat(40)}`, 10, null)).toEqual({
    text: `${"x".repeat(40)}...(truncated)`,
    truncated: true,
  });
});

test("truncateTokens untruncated inputs round-trip byte-identical", () => {
  expect(truncateTokens("one two", 5, null)).toEqual({ text: "one two", truncated: false });
});
