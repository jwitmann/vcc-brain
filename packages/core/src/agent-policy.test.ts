import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { Result } from "./utils.ts";

import {
  agentGuidanceSection,
  combineAgentGuidance,
  DEFAULT_AGENT_POLICY,
  DEFAULT_POLICY_KEY,
  MAX_AGENT_GUIDANCE_CHARS,
  parseAgentPolicyMap,
  resolveAgentGuidanceText,
  resolveAgentPolicy,
  resolveProjectField,
  type AgentPolicy,
  type AgentPolicyMap,
} from "./agent-policy.ts";

const OFF: AgentPolicy = {
  memoryContext: false,
  maintenance: false,
  guidance: [],
  guidanceFiles: [],
};

test("absent block yields a copy of the base map, defaulting to empty", () => {
  for (const block of [undefined, null]) {
    const result = parseAgentPolicyMap(block, undefined);
    expect(result).toEqual({ ok: true, value: new Map() });
  }
});

test("absent block preserves the passed base without aliasing it", () => {
  const base: AgentPolicyMap = new Map([["reviewer", OFF]]);
  const result = parseAgentPolicyMap(undefined, base);
  expect(result).toEqual({ ok: true, value: base });
  if (result.ok) {
    expect(result.value).not.toBe(base);
  }
});

test("rejects a wrong-typed block", () => {
  const result = parseAgentPolicyMap(["reviewer"], undefined);
  expect(result.ok).toBe(false);
});

test("absent entry fields default to the permissive policy", () => {
  const result = parseAgentPolicyMap({ reviewer: {} }, undefined);
  expect(result).toEqual({
    ok: true,
    value: new Map([["reviewer", DEFAULT_AGENT_POLICY]]),
  });
});

test("parses both switches plus inline and file guidance", () => {
  const result = parseAgentPolicyMap(
    {
      oracle: {
        memoryContext: true,
        maintenance: false,
        guidance: "Never write to the Brain.",
        guidanceFiles: ["./agents/oracle.md"],
      },
    },
    undefined,
  );
  expect(result).toEqual({
    ok: true,
    value: new Map([
      [
        "oracle",
        {
          memoryContext: true,
          maintenance: false,
          guidance: ["Never write to the Brain."],
          guidanceFiles: ["./agents/oracle.md"],
        },
      ],
    ]),
  });
});

test("accepts array-form guidance and guidance files", () => {
  const result = parseAgentPolicyMap(
    { reviewer: { guidance: ["one", "two"], guidanceFiles: ["a.md", "b.md"] } },
    undefined,
  );
  expect(result).toEqual({
    ok: true,
    value: new Map([
      [
        "reviewer",
        {
          ...DEFAULT_AGENT_POLICY,
          guidance: ["one", "two"],
          guidanceFiles: ["a.md", "b.md"],
        },
      ],
    ]),
  });
});

test("ignores unknown entry keys", () => {
  const result = parseAgentPolicyMap({ reviewer: { bogus: 1, memoryContext: false } }, undefined);
  expect(result).toEqual({
    ok: true,
    value: new Map([["reviewer", { ...DEFAULT_AGENT_POLICY, memoryContext: false }]]),
  });
});

test("accepts empty-string inline guidance as a no-op", () => {
  const result = parseAgentPolicyMap({ reviewer: { guidance: "" } }, undefined);
  expect(result).toEqual({
    ok: true,
    value: new Map([["reviewer", { ...DEFAULT_AGENT_POLICY, guidance: [""] }]]),
  });
});

test("partial per-agent overrides preserve the sibling fields from the base", () => {
  const base: AgentPolicyMap = new Map([
    ["reviewer", { ...DEFAULT_AGENT_POLICY, maintenance: false }],
  ]);
  const result = parseAgentPolicyMap({ reviewer: { memoryContext: false } }, base);
  expect(result).toEqual({
    ok: true,
    value: new Map([
      ["reviewer", { ...DEFAULT_AGENT_POLICY, memoryContext: false, maintenance: false }],
    ]),
  });
});

test("merging leaves the base map unchanged", () => {
  const base: AgentPolicyMap = new Map([["reviewer", OFF]]);
  const result = parseAgentPolicyMap({ newcomer: {} }, base);
  expect(result.ok).toBe(true);
  expect(base).toEqual(new Map([["reviewer", OFF]]));
  if (result.ok) {
    expect(result.value).not.toBe(base);
  }
});

test("rejects null and non-object per-agent entries", () => {
  expect(parseAgentPolicyMap({ reviewer: null }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: "off" }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: [] }, undefined).ok).toBe(false);
});

test("rejects wrong-typed switches, guidance, and guidance files", () => {
  expect(parseAgentPolicyMap({ reviewer: { memoryContext: "no" } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { maintenance: 0 } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { guidance: 42 } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { guidance: ["ok", 7] } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { guidanceFiles: 42 } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { guidanceFiles: [""] } }, undefined).ok).toBe(false);
  expect(parseAgentPolicyMap({ reviewer: { guidanceFiles: "" } }, undefined).ok).toBe(false);
});

test("rejects inline guidance over the character budget", () => {
  const result = parseAgentPolicyMap(
    { reviewer: { guidance: "x".repeat(MAX_AGENT_GUIDANCE_CHARS + 1) } },
    undefined,
  );
  expect(result.ok).toBe(false);
});

test("rejects inline guidance whose joined form exceeds the budget", () => {
  const half = "x".repeat(MAX_AGENT_GUIDANCE_CHARS / 2);
  const result = parseAgentPolicyMap({ reviewer: { guidance: [half, half] } }, undefined);
  expect(result.ok).toBe(false);
});

test("resolve returns the first matching key in order", () => {
  const policies: AgentPolicyMap = new Map([
    ["reviewer", OFF],
    ["subagent", { ...DEFAULT_AGENT_POLICY, maintenance: false }],
  ]);
  expect(resolveAgentPolicy(policies, ["reviewer", "subagent"])).toEqual(OFF);
  expect(resolveAgentPolicy(policies, ["unknown", "subagent"])).toEqual({
    ...DEFAULT_AGENT_POLICY,
    maintenance: false,
  });
});

test("resolve falls back to the default entry before the built-in default", () => {
  const fallback: AgentPolicy = { ...DEFAULT_AGENT_POLICY, maintenance: false };
  const policies: AgentPolicyMap = new Map([[DEFAULT_POLICY_KEY, fallback]]);
  expect(resolveAgentPolicy(policies, ["ghost"])).toEqual(fallback);
  expect(resolveAgentPolicy(policies, [])).toEqual(fallback);
});

test("resolve prefers a named entry over the default entry", () => {
  const policies: AgentPolicyMap = new Map([
    [DEFAULT_POLICY_KEY, { ...DEFAULT_AGENT_POLICY, maintenance: false }],
    ["reviewer", OFF],
  ]);
  expect(resolveAgentPolicy(policies, ["reviewer"])).toEqual(OFF);
});

test("resolve falls back to the built-in default without any match", () => {
  expect(resolveAgentPolicy(new Map(), [])).toEqual(DEFAULT_AGENT_POLICY);
  expect(resolveAgentPolicy(new Map(), ["ghost"])).toEqual(DEFAULT_AGENT_POLICY);
});

test("resolveProjectField inherits, parses, and warns", () => {
  const warnings: string[] = [];
  const parse = (
    block: Record<string, unknown> | null,
    base: number,
  ): Result<number, { message: string }> => {
    if (block === null) return { ok: true, value: base };
    return typeof block.enabled === "number"
      ? { ok: true, value: block.enabled }
      : { ok: false, error: { message: "bad" } };
  };
  expect(
    resolveProjectField({ ok: false, error: { message: "unreadable" } }, 7, parse, warnings),
  ).toBe(7);
  expect(resolveProjectField({ ok: true, value: null }, 7, parse, warnings)).toBe(7);
  expect(resolveProjectField({ ok: true, value: { enabled: 3 } }, 7, parse, warnings)).toBe(3);
  expect(resolveProjectField({ ok: true, value: {} }, 7, parse, warnings)).toBe(7);
  expect(warnings).toEqual(["bad"]);
});

test("resolveAgentGuidanceText skips IO without guidance", async () => {
  const warn = vi.fn();
  const text = await resolveAgentGuidanceText(DEFAULT_AGENT_POLICY, "/project", new Set(), warn);
  expect(text).toBe("");
  expect(warn).not.toHaveBeenCalled();
});

test("resolveAgentGuidanceText combines file contents with inline guidance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vcc-brain-agent-guidance-"));
  try {
    await writeFile(join(dir, "brief.md"), "File brief.");
    const text = await resolveAgentGuidanceText(
      { ...DEFAULT_AGENT_POLICY, guidance: ["Inline."], guidanceFiles: ["brief.md"] },
      dir,
      new Set(),
      vi.fn(),
    );
    expect(text).toBe(
      "<vcc-brain-agent-guidance>\nFile brief.\n\nInline.\n</vcc-brain-agent-guidance>",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveAgentGuidanceText warns once per unreadable file and drops it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vcc-brain-agent-guidance-"));
  try {
    const warn = vi.fn();
    const warned = new Set<string>();
    const policy: AgentPolicy = {
      ...DEFAULT_AGENT_POLICY,
      guidance: ["Inline."],
      guidanceFiles: ["missing.md"],
    };
    const first = await resolveAgentGuidanceText(policy, dir, warned, warn);
    const second = await resolveAgentGuidanceText(policy, dir, warned, warn);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("missing.md");
    expect(first).toBe("<vcc-brain-agent-guidance>\nInline.\n</vcc-brain-agent-guidance>");
    expect(second).toBe(first);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveAgentGuidanceText warns and drops to empty over the budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vcc-brain-agent-guidance-"));
  try {
    await writeFile(join(dir, "big.md"), "y");
    const warn = vi.fn();
    const text = await resolveAgentGuidanceText(
      {
        ...DEFAULT_AGENT_POLICY,
        guidance: ["x".repeat(MAX_AGENT_GUIDANCE_CHARS)],
        guidanceFiles: ["big.md"],
      },
      dir,
      new Set(),
      warn,
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(text).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agentGuidanceSection tags the resolved text", () => {
  expect(agentGuidanceSection("Be brief.")).toBe(
    "<vcc-brain-agent-guidance>\nBe brief.\n</vcc-brain-agent-guidance>",
  );
});

test("combine orders file contents before inline guidance and drops empties", () => {
  expect(combineAgentGuidance(["file one", ""], ["inline", ""])).toEqual({
    ok: true,
    value: "file one\n\ninline",
  });
  expect(combineAgentGuidance([], [])).toEqual({ ok: true, value: "" });
});

test("combine rejects resolved guidance over the character budget", () => {
  const result = combineAgentGuidance(["x".repeat(MAX_AGENT_GUIDANCE_CHARS)], ["y"]);
  expect(result.ok).toBe(false);
});
