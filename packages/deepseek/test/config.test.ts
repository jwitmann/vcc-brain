import { describe, expect, test } from "vitest";

import {
  DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG,
  parseProjectConfig,
  parseVccBrainConfig,
} from "../src/config.ts";

describe("vcc-brain-deepseek config", () => {
  test("absent config yields all-disabled defaults", () => {
    const parsed = parseVccBrainConfig(null);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual(DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG);
    expect(parsed.value.contextManagement.enabled).toBe(false);
    expect(parsed.value.brainUpdates.enabled).toBe(false);
    expect(parsed.value.preambleRefresh.enabled).toBe(false);
  });

  test("partial blocks fill defaults", () => {
    const parsed = parseVccBrainConfig({ contextManagement: { enabled: true } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.contextManagement.enabled).toBe(true);
    expect(parsed.value.contextManagement.ratio).toBe(
      DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG.contextManagement.ratio,
    );
    expect(parsed.value.brainUpdates.enabled).toBe(false);
  });

  test("wrong-typed values fail loudly", () => {
    expect(parseVccBrainConfig({ contextManagement: { enabled: "yes" } }).ok).toBe(false);
    expect(parseVccBrainConfig({ brainUpdates: { enabled: true, toolCallThreshold: 0 } }).ok).toBe(
      false,
    );
    expect(parseVccBrainConfig({ brainUpdates: { toolCallThreshold: 2.5 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: [] }).ok).toBe(false);
  });

  test("out-of-range knobs fail loudly instead of inverting semantics", () => {
    expect(parseVccBrainConfig({ contextManagement: { ratio: 0 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { ratio: -1 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { ratio: 1.5 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { hardCapTokens: -5 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { keepRecentTurns: 1.5 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { ratio: 1 } }).ok).toBe(true);
  });

  test("agents block parses, absents to empty, and wrong types fail loudly", () => {
    expect(parseVccBrainConfig(null).ok).toBe(true);
    const parsed = parseVccBrainConfig({
      agents: { reviewer: { memoryContext: false }, default: { maintenance: false } },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.agents.get("reviewer")).toEqual({
      memoryContext: false,
      maintenance: true,
      guidance: [],
      guidanceFiles: [],
    });
    expect(parsed.value.agents.get("default")).toEqual({
      memoryContext: true,
      maintenance: false,
      guidance: [],
      guidanceFiles: [],
    });
    expect(parseVccBrainConfig({ agents: { build: { maintenance: 0 } } }).ok).toBe(false);
    expect(parseVccBrainConfig({ agents: { build: null } }).ok).toBe(false);
    expect(parseVccBrainConfig({ agents: [1] }).ok).toBe(false);
  });

  test("redact block defaults on, parses fully, and fails loudly", () => {
    const absent = parseVccBrainConfig(null);
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(absent.value.redact).toEqual(DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG.redact);
    expect(absent.value.redact.enabled).toBe(true);
    const parsed = parseVccBrainConfig({
      redact: { enabled: false, preset: "strict", allows: ["EXAMPLE"] },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.redact).toEqual({
      enabled: false,
      preset: "strict",
      allows: ["EXAMPLE"],
    });
    expect(parseVccBrainConfig({ redact: { enabled: "yes" } }).ok).toBe(false);
    expect(parseVccBrainConfig({ redact: { preset: "nope" } }).ok).toBe(false);
    expect(parseVccBrainConfig({ redact: { allows: "x" } }).ok).toBe(false);
    expect(parseVccBrainConfig({ redact: [1] }).ok).toBe(false);
  });
});

test("pruning knobs default off with documented defaults", () => {
  expect(DEFAULT_CONTEXT_MANAGEMENT_CONFIG.pruneToolResults).toBe(false);
  expect(DEFAULT_CONTEXT_MANAGEMENT_CONFIG.pruneThresholdRatio).toBe(0.4);
  expect(DEFAULT_CONTEXT_MANAGEMENT_CONFIG.pruneFloorTokens).toBe(16000);
  const parsed = parseVccBrainConfig({ contextManagement: { enabled: true } });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.contextManagement.pruneToolResults).toBe(false);
  expect(parsed.value.contextManagement.pruneThresholdRatio).toBe(0.4);
  expect(parsed.value.contextManagement.pruneFloorTokens).toBe(16000);
});

test("pruning knobs accept valid overrides and pruneThresholdRatio of 1", () => {
  const parsed = parseVccBrainConfig({
    contextManagement: {
      enabled: true,
      pruneToolResults: true,
      pruneThresholdRatio: 0.35,
      pruneFloorTokens: 8000,
    },
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.contextManagement.pruneToolResults).toBe(true);
  expect(parsed.value.contextManagement.pruneThresholdRatio).toBe(0.35);
  expect(parsed.value.contextManagement.pruneFloorTokens).toBe(8000);
  expect(parseVccBrainConfig({ contextManagement: { pruneThresholdRatio: 1 } }).ok).toBe(true);
});

test("pruning knobs reject wrong types and out-of-range values loudly", () => {
  for (const ratio of [0, -0.2, 1.01, "0.4", Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(parseVccBrainConfig({ contextManagement: { pruneThresholdRatio: ratio } }).ok).toBe(
      false,
    );
  }
  expect(parseVccBrainConfig({ contextManagement: { pruneToolResults: "yes" } }).ok).toBe(false);
  for (const floor of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(parseVccBrainConfig({ contextManagement: { pruneFloorTokens: floor } }).ok).toBe(false);
  }
});

test("project config merges partial pruning overrides and falls back per block on invalid values", () => {
  const base = parseVccBrainConfig({
    contextManagement: { pruneThresholdRatio: 0.3, pruneFloorTokens: 12000 },
  });
  expect(base.ok).toBe(true);
  if (!base.ok) return;

  const merged = parseProjectConfig({ contextManagement: { pruneToolResults: true } }, base.value);
  expect(merged.warnings).toEqual([]);
  expect(merged.config.contextManagement.pruneToolResults).toBe(true);
  expect(merged.config.contextManagement.pruneThresholdRatio).toBe(0.3);
  expect(merged.config.contextManagement.pruneFloorTokens).toBe(12000);

  const invalid = parseProjectConfig(
    { contextManagement: { pruneThresholdRatio: 0, pruneToolResults: true } },
    base.value,
  );
  expect(invalid.warnings.length).toBeGreaterThan(0);
  expect(invalid.config.contextManagement).toEqual(base.value.contextManagement);
});

test("compactable-span floor knobs default, validate, and merge per project", () => {
  expect(DEFAULT_CONTEXT_MANAGEMENT_CONFIG.compactTailReserveTokens).toBe(20000);
  expect(DEFAULT_CONTEXT_MANAGEMENT_CONFIG.compactMinSpanTokens).toBe(8000);
  const parsed = parseVccBrainConfig({
    contextManagement: { compactTailReserveTokens: 18000, compactMinSpanTokens: 5000 },
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.contextManagement.compactTailReserveTokens).toBe(18000);
  expect(parsed.value.contextManagement.compactMinSpanTokens).toBe(5000);
  for (const key of ["compactTailReserveTokens", "compactMinSpanTokens"] as const) {
    expect(parseVccBrainConfig({ contextManagement: { [key]: -1 } }).ok).toBe(false);
    expect(parseVccBrainConfig({ contextManagement: { [key]: "8000" } }).ok).toBe(false);
  }
  const merged = parseProjectConfig(
    { contextManagement: { compactMinSpanTokens: 12000 } },
    parsed.value,
  );
  expect(merged.warnings).toEqual([]);
  expect(merged.config.contextManagement.compactMinSpanTokens).toBe(12000);
  expect(merged.config.contextManagement.compactTailReserveTokens).toBe(18000);
});
