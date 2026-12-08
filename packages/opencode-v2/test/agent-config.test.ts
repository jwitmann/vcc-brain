import { DEFAULT_AGENT_POLICY } from "@jwitmann/vcc-brain-core/agent-policy";
import { expect, test } from "vitest";

import {
  DEFAULT_AGENTS_CONFIG,
  parseAgentsBlock,
  parseAgentsConfig,
  resolveAgentPolicy,
  type AgentPreamblePolicy,
  type AgentPreamblePolicyMap,
} from "../src/agent-config.ts";

const OFF: AgentPreamblePolicy = {
  memoryContext: false,
  maintenance: false,
  guidance: [],
  guidanceFiles: [],
};

test("absent options yield a copy of the base policies", () => {
  const result = parseAgentsConfig(undefined, undefined);

  expect(result.ok && result.value).toEqual(DEFAULT_AGENTS_CONFIG);
  if (result.ok) {
    expect(result.value).not.toBe(DEFAULT_AGENTS_CONFIG);
  }
  expect(resolveAgentPolicy(result.ok ? result.value : DEFAULT_AGENTS_CONFIG, "build")).toEqual(
    DEFAULT_AGENT_POLICY,
  );
});

test("absent block inherits the base map without aliasing it", () => {
  const base: AgentPreamblePolicyMap = new Map([["reviewer", OFF]]);
  const result = parseAgentsBlock(null, base);

  expect(result.ok && result.value).toEqual(base);
  if (result.ok) {
    expect(result.value).not.toBe(base);
  }
});

test("parses per-agent overrides off the vcc-brain.agents block", () => {
  const result = parseAgentsConfig(
    { "vcc-brain": { agents: { reviewer: { memoryContext: false } } } },
    undefined,
  );

  expect(result.ok && result.value.get("reviewer")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    memoryContext: false,
  });
  // Agents without an entry keep the default policy.
  expect(result.ok && result.value.get("build")).toBeUndefined();
});

test("merges overrides over the base map", () => {
  const base: AgentPreamblePolicyMap = new Map([
    ["reviewer", { ...DEFAULT_AGENT_POLICY, maintenance: false }],
  ]);
  const result = parseAgentsBlock({ reviewer: { memoryContext: false } }, base);

  expect(result.ok && result.value.get("reviewer")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    memoryContext: false,
    maintenance: false,
  });
});

test("parses guidance and the default entry", () => {
  const result = parseAgentsConfig(
    {
      "vcc-brain": {
        agents: {
          default: { maintenance: false },
          oracle: { guidance: "Prefer external sources.", guidanceFiles: ["o.md"] },
        },
      },
    },
    undefined,
  );

  expect(result.ok && result.value.get("default")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    maintenance: false,
  });
  expect(result.ok && result.value.get("oracle")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    guidance: ["Prefer external sources."],
    guidanceFiles: ["o.md"],
  });
  expect(resolveAgentPolicy(result.ok ? result.value : DEFAULT_AGENTS_CONFIG, "ghost")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    maintenance: false,
  });
});

test("rejects wrong-typed values instead of falling back", () => {
  expect(
    parseAgentsConfig({ "vcc-brain": { agents: { build: { memoryContext: "no" } } } }, undefined)
      .ok,
  ).toBe(false);
  expect(
    parseAgentsConfig({ "vcc-brain": { agents: { build: { maintenance: 0 } } } }, undefined).ok,
  ).toBe(false);
  expect(
    parseAgentsConfig({ "vcc-brain": { agents: { build: { guidanceFiles: [""] } } } }, undefined)
      .ok,
  ).toBe(false);
});

test("rejects non-object per-agent entries", () => {
  expect(parseAgentsConfig({ "vcc-brain": { agents: { build: [1] } } }, undefined).ok).toBe(false);
});

test("rejects null per-agent entries instead of resetting to defaults", () => {
  expect(parseAgentsConfig({ "vcc-brain": { agents: { build: null } } }, undefined).ok).toBe(false);
});

test("resolveAgentPolicy prefers the named entry over the default entry", () => {
  const policies: AgentPreamblePolicyMap = new Map([
    ["default", { ...DEFAULT_AGENT_POLICY, maintenance: false }],
    ["reviewer", OFF],
  ]);

  expect(resolveAgentPolicy(policies, "reviewer")).toEqual(OFF);
  expect(resolveAgentPolicy(policies, "build")).toEqual({
    ...DEFAULT_AGENT_POLICY,
    maintenance: false,
  });
  expect(resolveAgentPolicy(new Map(), "build")).toEqual(DEFAULT_AGENT_POLICY);
});
