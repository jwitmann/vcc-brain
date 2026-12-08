import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import { agentGuidanceSection, DEFAULT_AGENT_POLICY } from "@jwitmann/vcc-brain-core/agent-policy";

import { guidanceForAgent, resolveAgentGuidance } from "../src/guidance.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vcc-brain-opencode-guidance-"));
  dirs.push(dir);
  return dir;
}

test("resolves empty guidance to an empty map", async () => {
  const texts = await resolveAgentGuidance(new Map(), "/project", vi.fn());
  expect(texts).toEqual(new Map());
});

test("combines file contents with inline guidance in order", async () => {
  const dir = await makeProject();
  await mkdir(join(dir, ".vcc-brain", "agents"), { recursive: true });
  await writeFile(join(dir, ".vcc-brain", "agents", "oracle.md"), "File brief.");
  const policies = new Map([
    [
      "oracle",
      {
        ...DEFAULT_AGENT_POLICY,
        guidance: ["Inline note."],
        guidanceFiles: ["./.vcc-brain/agents/oracle.md"],
      },
    ],
  ]);

  const texts = await resolveAgentGuidance(policies, dir, vi.fn());

  expect(texts).toEqual(
    new Map([
      [
        "oracle",
        "<vcc-brain-agent-guidance>\nFile brief.\n\nInline note.\n</vcc-brain-agent-guidance>",
      ],
    ]),
  );
});

test("warns and drops files that cannot be read", async () => {
  const dir = await makeProject();
  const warn = vi.fn();
  const policies = new Map([
    [
      "oracle",
      { ...DEFAULT_AGENT_POLICY, guidance: ["Inline note."], guidanceFiles: ["missing.md"] },
    ],
  ]);

  const texts = await resolveAgentGuidance(policies, dir, warn);

  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toContain("missing.md");
  expect(texts).toEqual(
    new Map([["oracle", "<vcc-brain-agent-guidance>\nInline note.\n</vcc-brain-agent-guidance>"]]),
  );
});

test("warns and drops guidance over the budget", async () => {
  const dir = await makeProject();
  const warn = vi.fn();
  const policies = new Map([
    [
      "oracle",
      {
        ...DEFAULT_AGENT_POLICY,
        guidanceFiles: ["big.md"],
        guidance: ["x".repeat(8000)],
      },
    ],
  ]);
  await writeFile(join(dir, "big.md"), "y");

  const texts = await resolveAgentGuidance(policies, dir, warn);

  expect(warn).toHaveBeenCalledOnce();
  expect(texts).toEqual(new Map());
});

test("agentGuidanceSection tags the resolved text", () => {
  expect(agentGuidanceSection("Be brief.")).toBe(
    "<vcc-brain-agent-guidance>\nBe brief.\n</vcc-brain-agent-guidance>",
  );
});

test("guidanceForAgent prefers the named entry over the default entry", () => {
  const texts = new Map([
    ["default", "Default brief."],
    ["reviewer", "Reviewer brief."],
  ]);
  expect(guidanceForAgent(texts, "reviewer")).toBe("Reviewer brief.");
  expect(guidanceForAgent(texts, "ghost")).toBe("Default brief.");
  expect(guidanceForAgent(new Map(), "ghost")).toBe("");
});
