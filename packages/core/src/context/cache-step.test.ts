import { expect, test } from "vitest";

import {
  cacheMessageFromParts,
  canonicalJson,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
  normalizeDshParts,
} from "./cache-step.ts";
import { countRequestMessagesTokens, type RequestMessage } from "./tokens.ts";

const SYS_PARTS = [{ type: "text", text: "You are a careful coding assistant." }] as const;
const USER_PARTS = [{ type: "text", text: "Explain the surface fold in plain words." }] as const;
const ASSISTANT_PARTS = [
  { type: "text", text: "The surface fold replays append and replace markers in order." },
] as const;

function baselineOf(
  endedAtMs: number,
  modelKey: string | null,
  toolsSignature: string | null,
  messages: readonly { role: string; parts: readonly unknown[] }[],
) {
  return createCacheBaseline({
    endedAtMs,
    modelKey,
    toolsSignature,
    messages: messages.map(message => cacheMessageFromParts(message.role, message.parts)),
  });
}

test("canonicalJson sorts object keys recursively and follows JSON array semantics", () => {
  expect(canonicalJson({ b: 2, a: { z: 1, y: null } })).toBe('{"a":{"y":null,"z":1},"b":2}');
  expect(canonicalJson([undefined, { b: 1, a: 2 }])).toBe('[null,{"a":2,"b":1}]');
  expect(canonicalJson(Number.NaN)).toBe("null");
  expect(hashCanonical({ a: 1, b: [{ x: 2, y: 3 }] })).toBe(
    hashCanonical({ b: [{ y: 3, x: 2 }], a: 1 }),
  );
  expect(hashCanonical({ a: 1 })).not.toBe(hashCanonical({ a: 2 }));
});

test("cacheMessageFromParts counts text, reasoning, and tool-call tokens and signs role plus parts", () => {
  const parts = [
    { type: "text", text: "Let me inspect that file for you." },
    { type: "tool-call", id: "call-1", name: "read", input: '{"path":"src/a.ts"}' },
    { type: "reasoning", text: "Need to check imports first." },
  ] as const;
  const expectedTokens = countRequestMessagesTokens([
    { role: "assistant", content: parts } satisfies RequestMessage,
  ]);
  const message = cacheMessageFromParts("assistant", parts);
  expect(message.role).toBe("assistant");
  expect(message.tokens).toBe(expectedTokens);
  expect(message.tokens).toBeGreaterThan(0);
  expect(message.signature).toBe(hashCanonical({ role: "assistant", parts }));

  const developer = cacheMessageFromParts("developer", parts);
  expect(developer.role).toBe("developer");
  expect(developer.tokens).toBe(message.tokens);
  expect(developer.signature).not.toBe(message.signature);
});

test("createCacheBaseline derives systemSignature from system-role messages only and sums tokens", () => {
  const a = baselineOf(1000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  const b = baselineOf(2000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: [{ type: "text", text: "Different user text entirely." }] },
  ]);
  const c = baselineOf(3000, "p/m", "tools-a", [
    { role: "system", parts: [{ type: "text", text: "Updated system prompt." }] },
    { role: "user", parts: USER_PARTS },
  ]);
  const noSystem = baselineOf(4000, "p/m", "tools-a", [{ role: "user", parts: USER_PARTS }]);
  const noSystemAgain = baselineOf(5000, "p/m", "tools-a", [
    { role: "user", parts: [{ type: "text", text: "Another user message." }] },
  ]);

  expect(a.systemSignature).toBe(b.systemSignature);
  expect(a.systemSignature).not.toBe(c.systemSignature);
  expect(noSystem.systemSignature).toBe(noSystemAgain.systemSignature);
  expect(a.totalTokens).toBe(a.messages.reduce((sum, message) => sum + message.tokens, 0));
});

test("compareCacheBaselines uses first-step null/false/0 conventions", () => {
  const current = baselineOf(1000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  expect(compareCacheBaselines(null, current)).toEqual({
    sameModel: false,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 0,
    prefixTotalTokensEst: current.totalTokens,
    msSincePrevStep: null,
  });
});

test("compareCacheBaselines keeps full previous prompt as common prefix on pure tail growth", () => {
  const first = baselineOf(1000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  const second = baselineOf(4500, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
    { role: "assistant", parts: ASSISTANT_PARTS },
  ]);
  expect(compareCacheBaselines(first, second)).toEqual({
    sameModel: true,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: first.totalTokens,
    prefixTotalTokensEst: second.totalTokens,
    msSincePrevStep: 3500,
  });
});

test("compareCacheBaselines measures unchanged prefix through a mid-history cut, not zero", () => {
  const early1 = [
    { type: "text", text: "Early user turn one with enough words to count." },
  ] as const;
  const early2 = [
    { type: "text", text: "Early user turn two that will be compacted away." },
  ] as const;
  const later1 = [{ type: "text", text: "Recent user turn that survives compaction." }] as const;
  const previous = baselineOf(1000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: early1 },
    { role: "user", parts: early2 },
    { role: "user", parts: later1 },
  ]);
  const cutTokens = previous.messages[2]?.tokens;
  const prefixCutTokens = (previous.messages[0]?.tokens ?? 0) + (previous.messages[1]?.tokens ?? 0);
  expect(cutTokens ?? 0).toBeGreaterThan(0);

  const current = baselineOf(2000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: early1 },
    { role: "user", parts: [{ type: "text", text: "Summary of early turns." }] },
    { role: "user", parts: later1 },
  ]);
  const comparison = compareCacheBaselines(previous, current);
  expect(comparison.systemChanged).toBe(false);
  expect(comparison.sameModel).toBe(true);
  expect(comparison.prefixCommonTokensEst).toBe(prefixCutTokens);
  expect(comparison.prefixCommonTokensEst).toBeGreaterThan(0);
  expect(comparison.prefixCommonTokensEst).toBeLessThan(current.totalTokens);
});

test("compareCacheBaselines handles system, model, tools, and clock-skew changes", () => {
  const base = baselineOf(5000, "p/m", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  const systemChanged = baselineOf(6000, "p/m", "tools-a", [
    { role: "system", parts: [{ type: "text", text: "Brand new system instructions." }] },
    { role: "user", parts: USER_PARTS },
  ]);
  const systemComparison = compareCacheBaselines(base, systemChanged);
  expect(systemComparison.systemChanged).toBe(true);
  expect(systemComparison.prefixCommonTokensEst).toBe(0);

  const otherModel = baselineOf(6500, "p/other", "tools-a", [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  expect(compareCacheBaselines(base, otherModel).sameModel).toBe(false);
  expect(
    compareCacheBaselines(
      base,
      baselineOf(6600, null, "tools-a", [
        { role: "system", parts: SYS_PARTS },
        { role: "user", parts: USER_PARTS },
      ]),
    ).sameModel,
  ).toBe(false);
  expect(
    compareCacheBaselines(
      baselineOf(1000, null, "tools-a", [{ role: "system", parts: SYS_PARTS }]),
      base,
    ).sameModel,
  ).toBe(false);

  expect(
    compareCacheBaselines(
      base,
      baselineOf(7000, "p/m", "tools-b", [
        { role: "system", parts: SYS_PARTS },
        { role: "user", parts: USER_PARTS },
      ]),
    ).toolsChanged,
  ).toBe(true);
  expect(
    compareCacheBaselines(
      base,
      baselineOf(7000, "p/m", null, [
        { role: "system", parts: SYS_PARTS },
        { role: "user", parts: USER_PARTS },
      ]),
    ).toolsChanged,
  ).toBe(null);
  const previousNullTools = baselineOf(1000, "p/m", null, [
    { role: "system", parts: SYS_PARTS },
    { role: "user", parts: USER_PARTS },
  ]);
  expect(compareCacheBaselines(previousNullTools, base).toolsChanged).toBe(null);

  expect(
    compareCacheBaselines(
      base,
      baselineOf(1000, "p/m", "tools-a", [
        { role: "system", parts: SYS_PARTS },
        { role: "user", parts: USER_PARTS },
      ]),
    ).msSincePrevStep,
  ).toBe(0);
});

test("normalizeDshParts maps text, reasoning, and tool-call blocks for Core token counting", () => {
  expect(
    normalizeDshParts([
      { type: "text", text: "hello" },
      { type: "reasoning", text: "thinking" },
      { type: "tool-call", id: "call-1", name: "bash", arguments: '{"cmd":"ls"}' },
      { type: "tool-call", arguments: { b: 2, a: 1 } },
    ]),
  ).toEqual([
    { type: "text", text: "hello" },
    { type: "reasoning", text: "thinking" },
    { type: "tool-call", id: "call-1", name: "bash", input: '{"cmd":"ls"}' },
    { type: "tool-call", id: "", name: "", input: '{"a":1,"b":2}' },
  ]);
});

test("normalizeDshParts replaces image and file attachments with metadata-only placeholders", () => {
  expect(
    normalizeDshParts([
      {
        type: "image",
        attachment: { attachmentId: "att-1", bytes: 2048 },
      },
      {
        type: "image",
        attachment: { attachmentId: "att-off", bytes: -5 },
        offloaded: true,
      },
      {
        type: "file",
        attachment: { name: "notes.md", attachmentId: "att-2", bytes: 512 },
      },
      {
        type: "file",
        attachment: { bytes: Number.NaN },
      },
    ]),
  ).toEqual([
    { type: "text", text: "[image id=att-1 bytes=2048]" },
    { type: "text", text: "[image id=att-off bytes=0 offloaded]" },
    { type: "text", text: '[file name="notes.md" bytes=512 id=att-2]' },
    { type: "text", text: '[file name="" bytes=0 id=]' },
  ]);
});

test("normalizeDshParts canonicalizes malformed text, unknown, missing-attachment, and non-record blocks", () => {
  expect(
    normalizeDshParts([
      { type: "text", text: 123 },
      { type: "image", attachment: "not-a-record" },
      { type: "tool-result", result: "raw" },
      null,
      "plain",
    ]),
  ).toEqual([
    { type: "text", text: '{"text":123,"type":"text"}' },
    { type: "text", text: '{"attachment":"not-a-record","type":"image"}' },
    { type: "text", text: '{"result":"raw","type":"tool-result"}' },
    { type: "text", text: "null" },
    { type: "text", text: '"plain"' },
  ]);
});
