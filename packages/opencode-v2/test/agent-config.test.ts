import { expect, test } from "vitest";

import {
  DEFAULT_AGENT_PREAMBLE_POLICY,
  DEFAULT_AGENTS_CONFIG,
  parseAgentPolicy,
  parseAgentsBlock,
  parseAgentsConfig,
  resolveAgentPolicy,
  type AgentPreamblePolicyMap,
} from "../src/agent-config.ts";

test("absent options yield the base policies", () => {
  const result = parseAgentsConfig(undefined);

  expect(result.ok && result.value).toBe(DEFAULT_AGENTS_CONFIG);
  expect(resolveAgentPolicy(result.ok ? result.value : DEFAULT_AGENTS_CONFIG, "build")).toEqual(
    DEFAULT_AGENT_PREAMBLE_POLICY,
  );
});

test("absent block inherits the base map", () => {
  const base: AgentPreamblePolicyMap = new Map([
    ["reviewer", { memoryContext: false, maintenance: true }],
  ]);
  const result = parseAgentsBlock(null, base);

  expect(result.ok && result.value).toBe(base);
});

test("parses per-agent overrides off the vcc-brain.agents block", () => {
  const result = parseAgentsConfig({
    "vcc-brain": { agents: { reviewer: { memoryContext: false } } },
  });

  expect(result.ok && result.value.get("reviewer")).toEqual({
    memoryContext: false,
    maintenance: true,
  });
  // Agents without an entry keep the default policy.
  expect(result.ok && result.value.get("build")).toBeUndefined();
});

test("merges overrides over the base map", () => {
  const base: AgentPreamblePolicyMap = new Map([
    ["reviewer", { memoryContext: true, maintenance: true }],
  ]);
  const result = parseAgentsBlock({ reviewer: { memoryContext: false } }, base);

  expect(result.ok && result.value.get("reviewer")).toEqual({
    memoryContext: false,
    maintenance: true,
  });
});

test("accepts explicit per-agent maintenance overrides", () => {
  const result = parseAgentsConfig({
    "vcc-brain": {
      agents: { reviewer: { memoryContext: false, maintenance: false } },
    },
  });

  expect(result.ok && result.value.get("reviewer")).toEqual({
    memoryContext: false,
    maintenance: false,
  });
});

test("rejects wrong-typed values instead of falling back", () => {
  expect(
    parseAgentsConfig({ "vcc-brain": { agents: { build: { memoryContext: "no" } } } }).ok,
  ).toBe(false);
  expect(parseAgentsConfig({ "vcc-brain": { agents: { build: { maintenance: 0 } } } }).ok).toBe(
    false,
  );
});

test("rejects non-object per-agent entries", () => {
  const result = parseAgentsConfig({ "vcc-brain": { agents: { build: [1] } } });

  expect(result.ok).toBe(false);
});

test("rejects null per-agent entries instead of resetting to defaults", () => {
  const result = parseAgentsConfig({ "vcc-brain": { agents: { build: null } } });

  expect(result.ok).toBe(false);
});

test("parseAgentPolicy applies defaults for partial overrides", () => {
  const result = parseAgentPolicy("reviewer", { memoryContext: false });

  expect(result.ok && result.value).toEqual({ memoryContext: false, maintenance: true });
});

test("resolveAgentPolicy falls back to the default for unknown agents", () => {
  const policies: AgentPreamblePolicyMap = new Map([
    ["reviewer", { memoryContext: false, maintenance: false }],
  ]);

  expect(resolveAgentPolicy(policies, "reviewer")).toEqual({
    memoryContext: false,
    maintenance: false,
  });
  expect(resolveAgentPolicy(policies, "build")).toEqual(DEFAULT_AGENT_PREAMBLE_POLICY);
});
