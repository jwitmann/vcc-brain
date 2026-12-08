import { expect, test } from "vitest";

import { DSH_MAIN_AGENT_KEY, DSH_SUBAGENT_KEY, resolveDshAgentKeys } from "../src/agents.ts";

test("unrecognized shapes resolve the main key", () => {
  for (const agent of [undefined, null, 42, "agent", {}, { session: null }]) {
    expect(resolveDshAgentKeys(agent)).toEqual([DSH_MAIN_AGENT_KEY]);
  }
});

test("resolves the preset name from session meta or header", () => {
  expect(resolveDshAgentKeys({ session: { id: "s", meta: { agentPreset: "oracle" } } })).toEqual([
    "oracle",
    DSH_MAIN_AGENT_KEY,
  ]);
  expect(resolveDshAgentKeys({ session: { id: "s", header: { agentPreset: "oracle" } } })).toEqual([
    "oracle",
    DSH_MAIN_AGENT_KEY,
  ]);
  expect(resolveDshAgentKeys({ session: { id: "s", meta: { agentPreset: "" } } })).toEqual([
    DSH_MAIN_AGENT_KEY,
  ]);
});

test("detects subagents by origin, parent, or lineage", () => {
  expect(resolveDshAgentKeys({ session: { id: "s", meta: { origin: "subagent" } } })).toEqual([
    DSH_SUBAGENT_KEY,
  ]);
  expect(
    resolveDshAgentKeys({ session: { id: "s" }, parentAgent: { session: { id: "p" } } }),
  ).toEqual([DSH_SUBAGENT_KEY]);
  expect(
    resolveDshAgentKeys({ session: { id: "s", header: { parentSession: "/x.jsonl" } } }),
  ).toEqual([DSH_SUBAGENT_KEY]);
});

test("prefers the preset name and still marks the class", () => {
  expect(
    resolveDshAgentKeys({
      session: { id: "s", meta: { agentPreset: "scout", origin: "subagent" } },
      parentAgent: { session: { id: "p" } },
    }),
  ).toEqual(["scout", DSH_SUBAGENT_KEY]);
});
