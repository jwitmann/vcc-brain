import { expect, test } from "vitest";

import {
  DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  parseContextManagementBlock,
  parseContextManagementConfig,
  toRetentionPolicy,
} from "../src/context-config.ts";

test("absent options yield the defaults, disabled", () => {
  const result = parseContextManagementConfig(undefined);
  expect(result).toEqual({ ok: true, value: DEFAULT_CONTEXT_MANAGEMENT_CONFIG });
  expect(result.ok && result.value.enabled).toBe(false);
});

test("parses a full block", () => {
  const result = parseContextManagementConfig({
    "vcc-brain": {
      contextManagement: {
        enabled: true,
        ratio: 0.7,
        hardCapTokens: 200000,
        keepRecentTurns: 5,
        compactOnComplete: false,
        compactFloorTokens: 16000,
      },
    },
  });

  expect(result.ok && result.value).toEqual({
    enabled: true,
    ratio: 0.7,
    hardCapTokens: 200000,
    keepRecentTurns: 5,
    compactOnComplete: false,
    compactFloorTokens: 16000,
    omissionRetentionDays: 30,
    omissionMaxBytes: 33554432,
    omissionMaxPayloads: 2000,
  });
});

test("partial blocks inherit defaults", () => {
  const result = parseContextManagementConfig({
    "vcc-brain": { contextManagement: { enabled: true, ratio: 0.5 } },
  });

  expect(result.ok && result.value).toEqual({
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    enabled: true,
    ratio: 0.5,
  });
});

test("rejects wrong-typed values instead of falling back", () => {
  const ratio = parseContextManagementConfig({
    "vcc-brain": { contextManagement: { enabled: true, ratio: "high" } },
  });
  expect(ratio.ok).toBe(false);

  const enabled = parseContextManagementConfig({
    "vcc-brain": { contextManagement: { enabled: "yes" } },
  });
  expect(enabled.ok).toBe(false);
});

test("a stale mode key is ignored as an unknown key", () => {
  const result = parseContextManagementConfig({
    "vcc-brain": { contextManagement: { enabled: true, mode: "vcc" } },
  });
  expect(result.ok).toBe(true);
  expect(result.ok && result.value).toEqual({
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    enabled: true,
  });
  expect("mode" in (result.ok ? result.value : {})).toBe(false);
});

test("rejects non-object blocks", () => {
  const block = parseContextManagementConfig({ "vcc-brain": { contextManagement: [1, 2] } });
  expect(block.ok).toBe(false);
});

test("retention config fields default from base and accept positive overrides", () => {
  const baseResult = parseContextManagementBlock({});
  expect(baseResult.ok && baseResult.value.omissionRetentionDays).toBe(30);
  expect(baseResult.ok && baseResult.value.omissionMaxBytes).toBe(32 * 1024 * 1024);
  expect(baseResult.ok && baseResult.value.omissionMaxPayloads).toBe(2000);

  const custom = parseContextManagementBlock({
    omissionRetentionDays: 7,
    omissionMaxBytes: 1024,
    omissionMaxPayloads: 50,
  });
  expect(custom.ok).toBe(true);
  if (!custom.ok) return;
  expect(toRetentionPolicy(custom.value)).toEqual({
    maxAgeMs: 7 * 86_400_000,
    maxBytes: 1024,
    maxPayloads: 50,
  });

  const inherited = parseContextManagementBlock({}, custom.value);
  expect(inherited.ok && inherited.value.omissionRetentionDays).toBe(7);
  expect(inherited.ok && inherited.value.omissionMaxBytes).toBe(1024);
});

test("retention config null disables each dimension and maps to null RetentionPolicy fields", () => {
  const parsed = parseContextManagementBlock({
    omissionRetentionDays: null,
    omissionMaxBytes: null,
    omissionMaxPayloads: null,
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(toRetentionPolicy(parsed.value)).toEqual({
    maxAgeMs: null,
    maxBytes: null,
    maxPayloads: null,
  });
});

test("retention config rejects 0, negatives, non-integers where applicable, and non-numbers", () => {
  for (const [key, bad] of [
    ["omissionRetentionDays", 0],
    ["omissionRetentionDays", -1],
    ["omissionRetentionDays", "30"],
    ["omissionRetentionDays", Number.NaN],
    ["omissionMaxBytes", 0],
    ["omissionMaxBytes", -100],
    ["omissionMaxBytes", 1.5],
    ["omissionMaxPayloads", 0],
    ["omissionMaxPayloads", 10.5],
  ] as Array<[string, unknown]>) {
    const parsed = parseContextManagementBlock({ [key]: bad });
    expect(parsed.ok, `${key}=${String(bad)} must fail`).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.message).toContain(key);
    }
  }
});

test("project block overrides null to number and number to null and treats undefined as absent", () => {
  const nullBase: ContextManagementConfig = {
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    omissionRetentionDays: null,
    omissionMaxPayloads: null,
  };
  const toNumber = parseContextManagementBlock(
    { omissionRetentionDays: 14, omissionMaxPayloads: 500 },
    nullBase,
  );
  expect(toNumber.ok && toNumber.value.omissionRetentionDays).toBe(14);
  expect(toNumber.ok && toNumber.value.omissionMaxPayloads).toBe(500);

  const toNull = parseContextManagementBlock({ omissionRetentionDays: null }, nullBase);
  expect(toNull.ok && toNull.value.omissionRetentionDays).toBeNull();

  const undef = parseContextManagementBlock({ omissionRetentionDays: undefined }, nullBase);
  expect(undef.ok && undef.value.omissionRetentionDays).toBeNull();

  const floatDays = parseContextManagementBlock({ omissionRetentionDays: 0.5 });
  expect(floatDays.ok && floatDays.value.omissionRetentionDays).toBe(0.5);
});
