import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { piStateRoots } from "../src/context-handler.ts";
import {
  clearPiCompactionFailure,
  createPiSessionRuntime,
  recordPiCompactionFailure,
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

  test("a failed dispatch leaves no fired marker, so the next event retries", async () => {
    await enable();
    withBrain();
    const failing = triggerContext(95000);
    failing.compact.mockImplementationOnce(() => {
      throw new Error("host predates compact");
    });
    expect(await maybeRequestCompaction("request", failing as never, runtime)).toEqual({
      requested: false,
    });
    const retry = triggerContext(95000);
    expect(await maybeRequestCompaction("request", retry as never, runtime)).toEqual({
      requested: true,
    });
    expect(retry.compact).toHaveBeenCalledOnce();
  });

  test("a stale mode key is ignored: requests still carry shaping instructions", async () => {
    await enable({ mode: "vcc" });
    withBrain();
    const context = triggerContext(95000);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: true,
    });
    expect(context.compact).toHaveBeenCalledOnce();
    expect(context.compact.mock.calls[0]?.[0]).toHaveProperty("customInstructions");
  });
});

describe("trigger hydration and failure backoff", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-trigger-session-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function sessionContext(tokens: number | null) {
    return {
      getContextUsage: () => ({ tokens, contextWindow: 100000, percent: 50 }),
      compact: vi.fn(),
      hasUI: false,
      sessionManager: { getSessionId: () => "hydrated-session", getSessionDir: () => dir },
    };
  }

  function withHydratedBrain(): void {
    setPiBrainAvailable(runtime, "hydrated-session", true);
  }

  test("hydrated dedup survives a process restart", async () => {
    await enable();
    withHydratedBrain();
    await appendReceipt(piStateRoots(dir).receiptRoot, "hydrated-session", {
      kind: "trim",
      trigger: "ratio",
      at: new Date().toISOString(),
      tokens: 95000,
      removed: 1000,
      omissions: 1,
    });
    // The receipt file itself is the seeding source: prove it exists
    // before the fresh process reads it.
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "vcc-brain", "receipts", "hydrated-session.log"))).toBe(true);
    // Fresh runtime (new process): the same level must not refire.
    runtime = createPiSessionRuntime();
    withHydratedBrain();
    const context = sessionContext(95000);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: false,
    });
    expect(context.compact).not.toHaveBeenCalled();
  });

  test("pre-remediation trim receipts do not seed suppression", async () => {
    await enable();
    withHydratedBrain();
    const { appendReceipt } = await import("@jwitmann/vcc-brain-core/context/receipts");
    const { piStateRoots } = await import("../src/context-handler.ts");
    // Old shape stored the reduction in both fields; the new code replays
    // only estimates, so this line must not suppress the next fire.
    await appendReceipt(piStateRoots(dir).receiptRoot, "hydrated-session", {
      kind: "trim",
      trigger: "ratio",
      at: new Date().toISOString(),
      tokens: 300,
      removed: 300,
      omissions: 1,
    });
    runtime = createPiSessionRuntime();
    withHydratedBrain();
    const context = sessionContext(95000);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: true,
    });
  });

  test("suppression installs no marker, so expiry re-evaluates the old baseline", async () => {
    await enable();
    withHydratedBrain();
    // Prime a real fired marker first: everything below must measure
    // growth against it, never against a suppressed estimate.
    const priming = sessionContext(85000);
    expect(await maybeRequestCompaction("request", priming as never, runtime)).toEqual({
      requested: true,
    });
    expect(priming.compact).toHaveBeenCalledOnce();
    await recordPiCompactionFailure(runtime, piStateRoots(dir).base, "hydrated-session", 95000);
    // Suppressed at the same estimate — without installing a new marker.
    const suppressed = sessionContext(95000);
    expect(await maybeRequestCompaction("request", suppressed as never, runtime)).toEqual({
      requested: false,
    });
    expect(suppressed.compact).not.toHaveBeenCalled();
    await clearPiCompactionFailure(runtime, piStateRoots(dir).base, "hydrated-session");
    // Post-cooldown growth is measured from the last real request (85000),
    // not the suppressed estimate, so this fires immediately.
    const grown = sessionContext(95000);
    expect(await maybeRequestCompaction("request", grown as never, runtime)).toEqual({
      requested: true,
    });
  });

  test("a recorded failure suppresses re-requests until growth returns", async () => {
    await enable();
    withHydratedBrain();
    await recordPiCompactionFailure(runtime, piStateRoots(dir).base, "hydrated-session", 95000);
    const context = sessionContext(95000);
    expect(await maybeRequestCompaction("request", context as never, runtime)).toEqual({
      requested: false,
    });
    expect(context.compact).not.toHaveBeenCalled();
    await clearPiCompactionFailure(runtime, piStateRoots(dir).base, "hydrated-session");
    const retry = sessionContext(120000);
    expect(await maybeRequestCompaction("request", retry as never, runtime)).toEqual({
      requested: true,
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
