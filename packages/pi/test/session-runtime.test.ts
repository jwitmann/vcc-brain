import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  createPiSessionRuntime,
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  PI_FAILED_COMPACTION_COOLDOWN_MS,
  piSessionDir,
  piSessionID,
  piShouldSuppressCompactionRequest,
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

  test("an unknown session clears everything including hydration and backoff", () => {
    const runtime = createPiSessionRuntime();
    setPiBrainAvailable(runtime, "s1", true);
    runtime.preambleSessionID = "s1";
    runtime.hydrated.add("s1");
    runtime.lastCompactionFailure.set("s1", { at: 1, estimate: 2 });
    resetPiSessionRuntime(runtime, null);
    expect(isPiBrainAvailable(runtime, "s1")).toBe(false);
    expect(runtime.hydrated.has("s1")).toBe(false);
    expect(runtime.lastCompactionFailure.has("s1")).toBe(false);
    expect(runtime.preambleSessionID).toBeNull();
    expect(runtime.writeQueue.size).toBe(0);
  });
});

describe("piShouldSuppressCompactionRequest", () => {
  test("no failure never suppresses", () => {
    const runtime = createPiSessionRuntime();
    expect(piShouldSuppressCompactionRequest(runtime, "s1", 95000, 100000, Date.now())).toBe(false);
  });

  test("a fresh failure suppresses unconditionally", () => {
    const runtime = createPiSessionRuntime();
    const now = Date.now();
    runtime.lastCompactionFailure.set("s1", { at: now, estimate: 95000 });
    expect(piShouldSuppressCompactionRequest(runtime, "s1", 95000, 100000, now)).toBe(true);
    expect(piShouldSuppressCompactionRequest(runtime, "s1", 1000, 100000, now)).toBe(true);
  });

  test("past the cooldown the growth rule decides", () => {
    const runtime = createPiSessionRuntime();
    const at = Date.now() - PI_FAILED_COMPACTION_COOLDOWN_MS - 1000;
    runtime.lastCompactionFailure.set("s1", { at, estimate: 95000 });
    const now = Date.now();
    // Same level: still covered, no real growth.
    expect(piShouldSuppressCompactionRequest(runtime, "s1", 95000, 100000, now)).toBe(true);
    // Real growth past the dedup delta: allowed again.
    expect(piShouldSuppressCompactionRequest(runtime, "s1", 130000, 100000, now)).toBe(false);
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

test("lastOmissionFullSweepAt map initializes empty and clears/deletes on reset", () => {
  const runtime = createPiSessionRuntime();
  expect(runtime.lastOmissionFullSweepAt.size).toBe(0);

  runtime.lastOmissionFullSweepAt.set("s1", 100);
  runtime.lastOmissionFullSweepAt.set("s2", 200);
  resetPiSessionRuntime(runtime, "s1");
  expect(runtime.lastOmissionFullSweepAt.has("s1")).toBe(false);
  expect(runtime.lastOmissionFullSweepAt.get("s2")).toBe(200);

  resetPiSessionRuntime(runtime, null);
  expect(runtime.lastOmissionFullSweepAt.size).toBe(0);
});

test("unreceiptedTrim set initializes empty and clears/deletes on reset", () => {
  const runtime = createPiSessionRuntime();
  expect(runtime.unreceiptedTrim.size).toBe(0);
  runtime.unreceiptedTrim.add("s1");
  runtime.unreceiptedTrim.add("s2");
  resetPiSessionRuntime(runtime, "s1");
  expect(runtime.unreceiptedTrim.has("s1")).toBe(false);
  expect(runtime.unreceiptedTrim.has("s2")).toBe(true);
  resetPiSessionRuntime(runtime, null);
  expect(runtime.unreceiptedTrim.size).toBe(0);
});

test("piTuck, pending compaction, and timestamp fields initialize and reset cleanly", () => {
  const runtime = createPiSessionRuntime();
  expect(runtime.piTuckPresent).toBeNull();
  expect(runtime.pendingCompactionRequests.size).toBe(0);
  expect(runtime.lastCompactionAtBySession.size).toBe(0);
  expect(runtime.runEndedAtBySession.size).toBe(0);

  runtime.piTuckPresent = true;
  runtime.pendingCompactionRequests.set("s1", {
    cause: "task-complete",
    estimate: 50_000,
    shapedInstructions: true,
    at: 1,
  });
  runtime.lastCompactionAtBySession.set("s1", 10);
  runtime.runEndedAtBySession.set("s1", 9);
  resetPiSessionRuntime(runtime, "s1");
  expect(runtime.pendingCompactionRequests.has("s1")).toBe(false);
  expect(runtime.lastCompactionAtBySession.has("s1")).toBe(false);
  expect(runtime.runEndedAtBySession.has("s1")).toBe(false);
  expect(runtime.piTuckPresent).toBe(true);

  resetPiSessionRuntime(runtime, null);
  expect(runtime.piTuckPresent).toBeNull();
});
