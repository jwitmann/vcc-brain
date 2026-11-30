import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createPiSessionRuntime,
  setPiBrainAvailable,
  type PiSessionRuntime,
} from "../src/session-runtime.ts";
import {
  buildPiTriggerInstructions,
  maybeRequestCompaction,
  registerPiTriggers,
} from "../src/triggers.ts";

let home = "";
let runtime: PiSessionRuntime;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pi-home-"));
  runtime = createPiSessionRuntime();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function enable(overrides: Record<string, unknown> = {}) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(
    join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true, ...overrides } } }),
  );
  vi.stubEnv("HOME", home);
}

function triggerContext(tokens: number | null, window = 100000) {
  return {
    getContextUsage: () => ({ tokens, contextWindow: window, percent: 50 }),
    compact: vi.fn(),
    hasUI: false,
    sessionManager: { getSessionId: () => "trigger-session", getSessionDir: () => "/tmp/x" },
  };
}

function withBrain(): void {
  setPiBrainAvailable(runtime, "trigger-session", true);
}

describe("buildPiTriggerInstructions", () => {
  test("references the Brain for the host summarizer", () => {
    const instructions = buildPiTriggerInstructions();
    expect(instructions).toContain("<compaction-instructions>");
    expect(instructions).toContain("vcc-brain-read_omitted");
  });
});

describe("maybeRequestCompaction", () => {
  test("stays silent when disabled", async () => {
    vi.stubEnv("HOME", home);
    const context = triggerContext(95000);
    const result = await maybeRequestCompaction("request", context as never, runtime);
    expect(result).toEqual({ requested: false });
    expect(context.compact).not.toHaveBeenCalled();
  });

  test("stays silent without an initialized Brain, even past the ratio", async () => {
    await enable();
    const context = triggerContext(95000);
    const result = await maybeRequestCompaction("request", context as never, runtime);
    expect(result).toEqual({ requested: false });
    expect(context.compact).not.toHaveBeenCalled();
  });

  test("requests with shaping instructions past the ratio", async () => {
    await enable();
    withBrain();
    const context = triggerContext(95000);
    const result = await maybeRequestCompaction("request", context as never, runtime);
    expect(result).toEqual({ requested: true });
    expect(context.compact).toHaveBeenCalledOnce();
    const options = context.compact.mock.calls[0]?.[0] as { customInstructions?: string };
    expect(options.customInstructions).toContain("<compaction-instructions>");
  });

  test("stays silent below the ratio and dedups repeat fires", async () => {
    await enable();
    withBrain();
    const quiet = triggerContext(10000);
    expect(await maybeRequestCompaction("request", quiet as never, runtime)).toEqual({
      requested: false,
    });
    const loud = triggerContext(95000);
    expect(await maybeRequestCompaction("request", loud as never, runtime)).toEqual({
      requested: true,
    });
    // Same level again: no real growth, no second request.
    const again = triggerContext(95000);
    expect(await maybeRequestCompaction("request", again as never, runtime)).toEqual({
      requested: false,
    });
    expect(loud.compact).toHaveBeenCalledOnce();
  });

  test("hard cap fires regardless of window", async () => {
    await enable({ ratio: 0.99 });
    withBrain();
    const context = triggerContext(300000, 100000);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: true,
    });
  });

  test("task-complete fires above the floor, not below", async () => {
    await enable();
    withBrain();
    const above = triggerContext(50000);
    expect(await maybeRequestCompaction("task-complete", above as never, runtime)).toEqual({
      requested: true,
    });
    runtime = createPiSessionRuntime();
    withBrain();
    const below = triggerContext(1000);
    expect(await maybeRequestCompaction("task-complete", below as never, runtime)).toEqual({
      requested: false,
    });
  });

  test("unknown usage never requests", async () => {
    await enable();
    withBrain();
    const context = triggerContext(null);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: false,
    });
  });
});

describe("registerPiTriggers", () => {
  test("registers turn_end and agent_end", () => {
    const handlers = new Map<string, unknown>();
    registerPiTriggers(
      {
        on: (event: string, handler: unknown) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      runtime,
    );
    expect([...handlers.keys()].sort()).toEqual(["agent_end", "turn_end"]);
  });
});
