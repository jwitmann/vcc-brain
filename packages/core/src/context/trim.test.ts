import { expect, test } from "vitest";

import { countTextTokens, type RequestMessage } from "./tokens.ts";
import {
  DEFAULT_OUTPUT_TRIM_LIMIT,
  exceedsTrimLimit,
  planTrim,
  planTrimBatched,
  type OmissionRequest,
  type ResolveContentID,
} from "./trim.ts";

// A resolver backed by a Map mimics the omission store: the first request for
// a key allocates an ID; later requests reuse it, which is what makes
// re-trimming idempotent.
function mapResolver(calls: OmissionRequest[]): ResolveContentID {
  const ids = new Map<string, string>();
  let next = 1;
  return request => {
    calls.push(request);
    const existing = ids.get(request.key);
    if (existing !== undefined) {
      return existing;
    }
    const id = `omitted-${String(next).padStart(3, "0")}`;
    next += 1;
    ids.set(request.key, id);
    return id;
  };
}

const NO_RESOLVER: ResolveContentID = () => {
  throw new Error("No omission expected");
};

function textMessage(role: "user" | "assistant", text: string): RequestMessage {
  return { role, content: [{ type: "text", text }] };
}

function callMessage(
  tool: string,
  callID: string,
  input: unknown,
  output: unknown,
  resultType: "text" | "error" = "text",
): RequestMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "tool-call", id: callID, name: tool, input }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: callID,
          name: tool,
          result: { type: resultType, value: output },
        },
      ],
    },
  ];
}

function bigOutput(chars: number): string {
  return "x".repeat(chars);
}

test("preserves the requested assistant-turn tail", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "first"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, bigOutput(2000)),
    textMessage("user", "second"),
    ...callMessage("read", "toolu_2", { filePath: "/b" }, bigOutput(2000)),
    textMessage("user", "third"),
    ...callMessage("read", "toolu_3", { filePath: "/c" }, bigOutput(2000)),
  ];
  const requests: OmissionRequest[] = [];

  const plan = planTrim(messages, { keepRecentTurns: 1 }, mapResolver(requests));

  // The first two turns' reads are omitted; the most recent turn is protected.
  expect(requests.map(request => request.key)).toEqual(["toolu_1:output", "toolu_2:output"]);
  expect(plan.replacements).toHaveLength(2);
  const replacement = plan.replacements[0];
  expect(replacement?.messageIndex).toBe(2);
  const replacementPart = replacement?.part as { result: { value: string } };
  expect(String(replacementPart.result.value)).toContain("tool-output-omission-notice");
});

test("re-trimming is idempotent through the resolver", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "task"),
    ...callMessage("todowrite", "toolu_1", {}, "verbose todo output"),
  ];
  const requests: OmissionRequest[] = [];
  const resolver = mapResolver(requests);

  const first = planTrim(messages, { keepRecentTurns: 0 }, resolver);
  const second = planTrim(messages, { keepRecentTurns: 0 }, resolver);

  // todowrite is discarded without caching, so no omission requests at all.
  expect(requests).toEqual([]);
  expect(first.replacements).toEqual(second.replacements);
  expect(first.replacements).toHaveLength(1);
});

test("read output is always omitted while its path argument survives", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "look"),
    ...callMessage("read", "toolu_9", { filePath: "/tmp/report.txt" }, bigOutput(50)),
  ];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, mapResolver([]));

  expect(plan.replacements).toHaveLength(1);
  const noticePart = plan.replacements[0]?.part as { result: { value: string } };
  const notice = noticePart.result.value;
  expect(notice).toContain("<tool-output-omission-notice>");
  expect(notice).toContain("Content ID: omitted-001");
  // No replacement for the tool-call part: input untouched.
  expect(plan.replacements[0]?.messageIndex).toBe(2);
});

test("leaves tool-call inputs intact while omitting outputs", () => {
  const content = bigOutput(2000);
  const command = `run ${"x".repeat(2000)}`;
  const messages: RequestMessage[] = [
    textMessage("user", "edits"),
    ...callMessage("write", "toolu_w", { filePath: "/f", content }, content),
    ...callMessage("apply_patch", "toolu_p", { patchText: content }, content),
    ...callMessage(
      "edit",
      "toolu_e",
      { filePath: "/f", oldString: content, newString: content },
      content,
    ),
    ...callMessage("bash", "toolu_b", { command }, content),
  ];
  const requests: OmissionRequest[] = [];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, mapResolver(requests));

  // The omission store only ever holds outputs, and every replacement
  // targets a tool-result part (even message indexes): no tool-call part is
  // rewritten, so a placeholder can never enter session history as an
  // executable input.
  expect(requests.map(request => request.key)).toEqual([
    "toolu_w:output",
    "toolu_p:output",
    "toolu_e:output",
    "toolu_b:output",
  ]);
  expect(plan.replacements).toHaveLength(4);
  for (const replacement of plan.replacements) {
    expect(replacement.messageIndex % 2).toBe(0);
  }
  const serialized = JSON.stringify(plan.replacements);
  expect(serialized).not.toContain("[Omitted]");
  expect(serialized).not.toContain("<tool-input-omission-notice>");
});

test("omits default outputs only past 128 words or 1024 characters", () => {
  const atLimit = bigOutput(1024);
  const overLimit = bigOutput(1025);
  const messages: RequestMessage[] = [
    textMessage("user", "boundary"),
    ...callMessage("glob", "toolu_small", { pattern: "*" }, atLimit),
    ...callMessage("glob", "toolu_big", { pattern: "*" }, overLimit),
  ];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, mapResolver([]));

  const replaced = plan.replacements.map(replacement => replacement.messageIndex);
  expect(replaced).toEqual([4]);
});

test("task output uses the higher threshold", () => {
  const medium = bigOutput(2000);
  const messages: RequestMessage[] = [
    textMessage("user", "subtasks"),
    ...callMessage("task", "toolu_t", { prompt: "x" }, medium),
  ];

  // 2000 characters is over the default 1024 but under the task limit.
  expect(planTrim(messages, { keepRecentTurns: 0 }, NO_RESOLVER).replacements).toEqual([]);
});

test("never touches question output, pending calls, errored calls, or user text", () => {
  const messages: RequestMessage[] = [
    {
      role: "assistant",
      content: [
        // Pending call: no tool-result anywhere.
        { type: "tool-call", id: "toolu_pending", name: "read", input: { filePath: "/p" } },
      ],
    },
    {
      role: "tool",
      content: [
        // Errored call.
        {
          type: "tool-result",
          id: "toolu_err",
          name: "read",
          result: { type: "error", value: bigOutput(5000) },
        },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "toolu_err", name: "read", input: { filePath: "/e" } },
        { type: "tool-call", id: "toolu_q", name: "question", input: { questions: [] } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "toolu_q",
          name: "question",
          result: { type: "text", value: bigOutput(5000) },
        },
      ],
    },
    textMessage("user", bigOutput(5000)),
  ];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, NO_RESOLVER);
  expect(plan.replacements).toEqual([]);
});

test("skill output is discarded without caching", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "use skill"),
    ...callMessage("skill", "toolu_s", { name: "x" }, bigOutput(3000)),
  ];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, NO_RESOLVER);
  expect(plan.replacements).toHaveLength(1);
  const valuePart = plan.replacements[0]?.part as { result: { value: string } };
  const value = valuePart.result.value;
  expect(value).toContain("Skill contents omitted");
  expect(value).not.toContain("tool-output-omission-notice");
});

test("trailing assistantless turn is neither trimmed nor counted as protected", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "first"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, bigOutput(2000)),
    textMessage("user", "second"),
    ...callMessage("read", "toolu_2", { filePath: "/b" }, bigOutput(2000)),
    textMessage("user", "unanswered follow-up"),
  ];

  // The trailing user-only turn is dropped from planning, so keepRecentTurns 1
  // protects the second answered turn and the first read still trims.
  const requests: OmissionRequest[] = [];
  const plan = planTrim(messages, { keepRecentTurns: 1 }, mapResolver(requests));
  expect(requests.map(request => request.key)).toEqual(["toolu_1:output"]);
  expect(plan.replacements).toHaveLength(1);
  expect(plan.replacements[0]?.messageIndex).toBe(2);
});

test("leaves parts intact when no omission ID can be allocated", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "look"),
    ...callMessage("read", "toolu_9", { filePath: "/tmp/report.txt" }, bigOutput(2000)),
  ];

  const plan = planTrim(messages, { keepRecentTurns: 0 }, () => null);
  expect(plan.replacements).toEqual([]);
});

test("counts words like split on whitespace runs, stopping past the limit", () => {
  const words = (count: number) => `${"word ".repeat(count).trimEnd()}   \n\t`;
  const messages: RequestMessage[] = [
    textMessage("user", "boundary"),
    ...callMessage("glob", "toolu_exact", { pattern: "*" }, words(128)),
    ...callMessage("glob", "toolu_over", { pattern: "*" }, words(129)),
  ];

  // Both outputs stay far under 1024 characters; only the word count trips.
  const plan = planTrim(messages, { keepRecentTurns: 0 }, mapResolver([]));

  const replaced = plan.replacements.map(replacement => replacement.messageIndex);
  expect(replaced).toEqual([4]);
});

test("batched build with full IDs matches the resolving planner byte-identically", () => {
  const content = bigOutput(2000);
  const messages: RequestMessage[] = [
    textMessage("user", "work"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, content),
    ...callMessage("bash", "toolu_2", { command: `run ${"x".repeat(2000)}` }, "done"),
  ];

  const resolved = planTrim(messages, { keepRecentTurns: 0 }, mapResolver([]));
  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  const ids = new Map<string, string>();
  for (const [index, request] of batch.requests.entries()) {
    ids.set(request.key, `omitted-${String(index + 1).padStart(3, "0")}`);
  }
  expect(batch.build(ids)).toEqual(resolved);
});

test("batched build leaves parts without IDs intact", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "look"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, bigOutput(2000)),
    ...callMessage("read", "toolu_2", { filePath: "/b" }, bigOutput(2000)),
  ];

  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  expect(batch.requests).toHaveLength(2);

  // Only the first payload persisted; the second keeps its original output.
  const plan = batch.build(new Map([[batch.requests[0]?.key ?? "", "omitted-001"]]));
  expect(plan.replacements).toHaveLength(1);
  expect(plan.replacements[0]?.messageIndex).toBe(2);
});

test("batched requests carry single-encoded token counts", () => {
  const output = bigOutput(2000);
  const messages: RequestMessage[] = [
    textMessage("user", "read"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, output),
  ];

  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  expect(batch.requests).toHaveLength(1);
  expect(batch.requests[0]?.tokens).toBe(countTextTokens(output));
});

test("batched build omits the output without touching the input", () => {
  const command = `run ${"x".repeat(2000)}`;
  const messages: RequestMessage[] = [
    textMessage("user", "run"),
    ...callMessage("bash", "toolu_1", { command }, bigOutput(2000)),
  ];

  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  expect(batch.requests.map(request => request.key)).toEqual(["toolu_1:output"]);

  const plan = batch.build(new Map([["toolu_1:output", "omitted-001"]]));
  expect(plan.replacements).toHaveLength(1);
  expect(plan.replacements[0]?.messageIndex).toBe(2);
  const resultPart = plan.replacements[0]?.part as { result: { value: string } };
  expect(resultPart.result.value).toContain("<tool-output-omission-notice>");
  expect(resultPart.result.value).toContain("omitted-001");
  expect(resultPart.result.value).not.toContain("<tool-input-omission-notice>");
});

test("measure reports total applied replacement reduction, not just fresh keys", () => {
  const readOutput = bigOutput(2000);
  const taskOutput = bigOutput(2000);
  const messages: RequestMessage[] = [
    textMessage("user", "go"),
    ...callMessage("read", "toolu_1", { filePath: "/a" }, readOutput),
    ...callMessage("bash", "toolu_2", { command: "ls -la" }, taskOutput),
  ];

  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  expect(batch.requests).toHaveLength(2);

  // Pre-existing ID for toolu_1, missing ID for toolu_2 (simulating store failure on one key).
  const ids = new Map([["toolu_1:output", "omitted-009"]]);
  const partial = batch.measure(ids);
  const partialPlan = batch.build(ids);
  expect(partial.omissionCount).toBe(partialPlan.replacements.length);
  expect(partial.omissionCount).toBe(1);
  const partialFirst = partialPlan.replacements[0];
  if (!partialFirst) throw new Error("expected one replacement");
  const partialText = (partialFirst.part as { result: { value: string } }).result.value;
  expect(partial.removedTokens).toBe(
    Math.max(0, countTextTokens(readOutput) - countTextTokens(partialText)),
  );

  // Both resolved, including a pre-existing key: counts both replaced parts.
  const allIds = new Map([
    ["toolu_1:output", "omitted-009"],
    ["toolu_2:output", "omitted-010"],
  ]);
  const full = batch.measure(allIds);
  const fullPlan = batch.build(allIds);
  expect(full.omissionCount).toBe(2);
  expect(full.omissionCount).toBe(fullPlan.replacements.length);
  const [firstReplacement, secondReplacement] = fullPlan.replacements;
  if (!firstReplacement || !secondReplacement) throw new Error("expected two replacements");
  const firstText = (firstReplacement.part as { result: { value: string } }).result.value;
  const secondText = (secondReplacement.part as { result: { value: string } }).result.value;
  const expectedRemoved =
    Math.max(0, countTextTokens(readOutput) - countTextTokens(firstText))
    + Math.max(0, countTextTokens(taskOutput) - countTextTokens(secondText));
  expect(full.removedTokens).toBe(expectedRemoved);
});

test("measure counts direct todowrite replacements and matches build count", () => {
  const messages: RequestMessage[] = [
    textMessage("user", "todo"),
    ...callMessage("todowrite", "toolu_todo", { todos: [] }, bigOutput(500)),
  ];
  const batch = planTrimBatched(messages, { keepRecentTurns: 0 });
  const ids = new Map<string, string>();
  const plan = batch.build(ids);
  const measurement = batch.measure(ids);
  expect(plan.replacements.length).toBeGreaterThan(0);
  expect(measurement.omissionCount).toBe(plan.replacements.length);
  expect(measurement.removedTokens).toBeGreaterThan(0);
});

test("exceedsTrimLimit and DEFAULT_OUTPUT_TRIM_LIMIT expose the default trim floor", () => {
  expect(DEFAULT_OUTPUT_TRIM_LIMIT.words).toBe(128);
  expect(DEFAULT_OUTPUT_TRIM_LIMIT.chars).toBe(1024);
  expect(exceedsTrimLimit("word ".repeat(140), DEFAULT_OUTPUT_TRIM_LIMIT)).toBe(true);
  expect(exceedsTrimLimit("x".repeat(1100), DEFAULT_OUTPUT_TRIM_LIMIT)).toBe(true);
  expect(exceedsTrimLimit("short output", DEFAULT_OUTPUT_TRIM_LIMIT)).toBe(false);
});
