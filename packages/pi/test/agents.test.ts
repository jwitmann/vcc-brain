import { expect, test } from "vitest";

import {
  PI_MAIN_AGENT_KEY,
  PI_SUBAGENT_KEY,
  piAgentKeys,
  resolvePiAgentPolicy,
} from "../src/agents.ts";

function manager(header: { parentSession?: string } | null) {
  return { getHeader: () => header };
}

test("--no-session always resolves the subagent class", () => {
  const previous = [...process.argv];
  process.argv.push("--no-session");
  try {
    expect(piAgentKeys({ sessionManager: manager(null) })).toEqual([PI_SUBAGENT_KEY]);
  } finally {
    process.argv = previous;
  }
});

test("a lined session resolves main, a child session resolves subagent", () => {
  expect(piAgentKeys({ sessionManager: manager(null) })).toEqual([PI_MAIN_AGENT_KEY]);
  expect(piAgentKeys({ sessionManager: manager({}) })).toEqual([PI_MAIN_AGENT_KEY]);
  expect(piAgentKeys({ sessionManager: manager({ parentSession: "/s.jsonl" }) })).toEqual([
    PI_SUBAGENT_KEY,
  ]);
});

test("a throwing manager fails closed to main", () => {
  const context = {
    sessionManager: {
      getHeader: () => {
        throw new Error("no session");
      },
    },
  };
  expect(piAgentKeys(context)).toEqual([PI_MAIN_AGENT_KEY]);
});

test("policy resolution prefers the class entry over the default entry", () => {
  const policies = new Map([
    ["default", { memoryContext: true, maintenance: false, guidance: [], guidanceFiles: [] }],
    ["subagent", { memoryContext: false, maintenance: false, guidance: [], guidanceFiles: [] }],
  ]);
  const subagent = resolvePiAgentPolicy(policies, {
    sessionManager: manager({ parentSession: "/s.jsonl" }),
  });
  expect(subagent.memoryContext).toBe(false);
  const main = resolvePiAgentPolicy(policies, { sessionManager: manager(null) });
  expect(main).toEqual({
    memoryContext: true,
    maintenance: false,
    guidance: [],
    guidanceFiles: [],
  });
  expect(resolvePiAgentPolicy(new Map(), { sessionManager: manager(null) }).memoryContext).toBe(
    true,
  );
});
