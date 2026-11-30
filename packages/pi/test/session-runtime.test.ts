import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  createPiSessionRuntime,
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  piSessionDir,
  piSessionID,
  resetPiSessionRuntime,
  runPiSessionSerialized,
  setPiBrainAvailable,
} from "../src/session-runtime.ts";

describe("Brain availability", () => {
  test("defaults to unavailable and tracks explicit marks", () => {
    const runtime = createPiSessionRuntime();
    expect(isPiBrainAvailable(runtime, "s1")).toBe(false);
    setPiBrainAvailable(runtime, "s1", true);
    expect(isPiBrainAvailable(runtime, "s1")).toBe(true);
    setPiBrainAvailable(runtime, "s1", false);
    expect(isPiBrainAvailable(runtime, "s1")).toBe(false);
  });

  test("session helpers fail closed when the manager throws", () => {
    const context = {
      sessionManager: {
        getSessionId: () => {
          throw new Error("no session");
        },
        getSessionDir: () => {
          throw new Error("no session");
        },
      },
    };
    expect(piSessionID(context)).toBe(null);
    expect(piSessionDir(context)).toBe(null);
  });
});

describe("ensurePiBrainRefusal", () => {
  let dir = "";

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("records exactly one refusal receipt per session", async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-refusal-"));
    const runtime = createPiSessionRuntime();
    await ensurePiBrainRefusal(runtime, join(dir, "receipts"), "s1");
    await ensurePiBrainRefusal(runtime, join(dir, "receipts"), "s1");
    const receipt = await readFile(join(dir, "receipts", "s1.log"), "utf8");
    expect(receipt).toContain('"kind":"refusal"');
    expect(receipt).toContain('"reason":"brain-unavailable"');
    expect(receipt.trim().split("\n")).toHaveLength(1);
  });
});

describe("resetPiSessionRuntime", () => {
  test("bumps the epoch and releases only the named session", () => {
    const runtime = createPiSessionRuntime();
    const epoch = runtime.epoch;
    setPiBrainAvailable(runtime, "s1", true);
    setPiBrainAvailable(runtime, "s2", true);
    runtime.triggerState.set("s1", { fired: {} });
    resetPiSessionRuntime(runtime, "s1");
    expect(runtime.epoch).toBeGreaterThan(epoch);
    expect(isPiBrainAvailable(runtime, "s1")).toBe(false);
    expect(runtime.triggerState.has("s1")).toBe(false);
    expect(isPiBrainAvailable(runtime, "s2")).toBe(true);
  });

  test("an unknown session clears everything", () => {
    const runtime = createPiSessionRuntime();
    setPiBrainAvailable(runtime, "s1", true);
    resetPiSessionRuntime(runtime, null);
    expect(isPiBrainAvailable(runtime, "s1")).toBe(false);
    expect(runtime.writeQueue.size).toBe(0);
  });
});

describe("runPiSessionSerialized", () => {
  test("runs concurrent tasks in call order", async () => {
    const runtime = createPiSessionRuntime();
    const order: string[] = [];
    const slow = runPiSessionSerialized(runtime, "s1", async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push("first");
    });
    const fast = runPiSessionSerialized(runtime, "s1", async () => {
      order.push("second");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["first", "second"]);
  });

  test("a rejected task does not block the next one", async () => {
    const runtime = createPiSessionRuntime();
    const order: string[] = [];
    const failing = runPiSessionSerialized(runtime, "s1", async () => {
      order.push("failing");
      throw new Error("boom");
    });
    const next = runPiSessionSerialized(runtime, "s1", async () => {
      order.push("next");
    });
    await expect(failing).rejects.toThrow("boom");
    await next;
    expect(order).toEqual(["failing", "next"]);
  });

  test("sessions serialize independently and the queue drains", async () => {
    const runtime = createPiSessionRuntime();
    const order: string[] = [];
    await Promise.all([
      runPiSessionSerialized(runtime, "s1", async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        order.push("s1");
      }),
      runPiSessionSerialized(runtime, "s2", async () => {
        order.push("s2");
      }),
    ]);
    expect(order).toEqual(["s2", "s1"]);
    expect(runtime.writeQueue.size).toBe(0);
  });
});
