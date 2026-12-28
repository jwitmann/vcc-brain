import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { failureBackoffGet } from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { dispatchSessionEvent, type EventsDeps, registerSessionObservers } from "../src/events.ts";
import { maybeEnforceCompaction } from "../src/pre-step.ts";
import {
  countSessionCompletedCalls,
  createDshRuntime,
  ensureSessionHydrated,
  sessionRuntime,
} from "../src/runtime.ts";

function deps(overrides: Partial<EventsDeps> = {}): EventsDeps {
  return {
    config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: false },
    stateDirectory: "/tmp/vcc-brain-dsh-test-state",
    tokenMeter: {
      measure: () => {
        throw new Error("no meter in this test");
      },
      contextPressure: () => ({}),
    },
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    ...overrides,
  };
}

const session = { id: "session-test" };

describe("session-event tool counter", () => {
  test("pairs call and result by callId", async () => {
    const runtime = createDshRuntime();
    const d = deps();
    await dispatchSessionEvent(
      session,
      {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: "c1", name: "bash", arguments: "{}" },
      },
      d,
      runtime,
    );
    expect(countSessionCompletedCalls(sessionRuntime(runtime, session.id))).toBe(0);
    await dispatchSessionEvent(
      session,
      {
        type: "tool/result",
        data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1" } },
      },
      d,
      runtime,
    );
    expect(countSessionCompletedCalls(sessionRuntime(runtime, session.id))).toBe(1);
  });

  test("result without call does not count; operator tools excluded", async () => {
    const runtime = createDshRuntime();
    const d = deps();
    await dispatchSessionEvent(
      session,
      {
        type: "tool/result",
        data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "orphan" } },
      },
      d,
      runtime,
    );
    expect(countSessionCompletedCalls(sessionRuntime(runtime, session.id))).toBe(0);

    await dispatchSessionEvent(
      session,
      { type: "tool/call", data: { callId: "c2", name: "vcc-brain-recall" } },
      d,
      runtime,
    );
    await dispatchSessionEvent(
      session,
      { type: "tool/result", data: { message: { role: "tool", toolCallId: "c2" } } },
      d,
      runtime,
    );
    expect(countSessionCompletedCalls(sessionRuntime(runtime, session.id))).toBe(0);
  });

  test("non-completed turn/end never stashes compaction intent", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
    });
    await dispatchSessionEvent(
      session,
      { type: "turn/end", data: { turn: 1, reason: { kind: "error" } } },
      d,
      runtime,
    );
    expect(sessionRuntime(runtime, session.id).pendingCompaction).toBe(null);
  });

  test("assistant/message records provider cache reads from the event payload", async () => {
    const runtime = createDshRuntime();
    const d = deps();
    await dispatchSessionEvent(
      session,
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant" },
          usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 4 },
        },
      },
      d,
      runtime,
    );
    expect(sessionRuntime(runtime, session.id).lastStepCacheRead).toBe(4);
  });

  test("malformed events are ignored, never fatal", async () => {
    const runtime = createDshRuntime();
    const d = deps();
    await dispatchSessionEvent(null, null, d, runtime);
    await dispatchSessionEvent(session, { nope: true }, d, runtime);
    await dispatchSessionEvent(session, { type: "tool/call", data: {} }, d, runtime);
    expect(runtime.sessions.size).toBeLessThanOrEqual(1);
  });

  test("successful compaction writes a priced receipt from a fresh measurement", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
      tokenMeter: {
        measure: () => ({ totalTokens: 5000 }),
        contextPressure: () => ({}),
      },
    });
    await dispatchSessionEvent(
      session,
      { type: "compaction/end", data: { turn: 1, compactionId: "c1" } },
      d,
      runtime,
    );
    const entry = sessionRuntime(runtime, session.id);
    expect(entry.lastEstimate).toBe(5000);
    expect(entry.preambleRefreshPending).toBe(true);
    const log = await readFile(
      join("/tmp/vcc-brain-dsh-test-state", "context-log", `${session.id}.log`),
      "utf8",
    );
    const receipt = JSON.parse(log.trim().split("\n").pop() as string) as {
      kind: string;
      trigger: string;
      summarized: number;
    };
    expect(receipt.kind).toBe("compact");
    expect(receipt.trigger).toBe("manual");
    expect(receipt.summarized).toBe(5000);
  });

  test("compaction receipt attributes the engine from the summary provenance", async () => {
    for (const [provider, engine] of [
      ["dsh-compaction-vcc", "vcc"],
      ["deepseek-chat", "shaped"],
    ] as const) {
      const runtime = createDshRuntime();
      const d = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        tokenMeter: {
          measure: () => ({ totalTokens: 5000 }),
          contextPressure: () => ({}),
        },
      });
      await dispatchSessionEvent(
        session,
        {
          type: "compaction/summary",
          data: { provider, model: provider === "dsh-compaction-vcc" ? "vcc-compiler" : "x" },
        },
        d,
        runtime,
      );
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c1" } },
        d,
        runtime,
      );
      const log = await readFile(
        join("/tmp/vcc-brain-dsh-test-state", "context-log", `${session.id}.log`),
        "utf8",
      );
      const receipt = JSON.parse(log.trim().split("\n").pop() as string) as { engine: string };
      expect(receipt.engine).toBe(engine);
      // Consumed once: a later end without a new summary is unattributed.
      expect(sessionRuntime(runtime, session.id).lastCompactionSource).toBeNull();
    }
  });

  test("compaction receipt stays unknown with no observed summary", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
      tokenMeter: {
        measure: () => ({ totalTokens: 5000 }),
        contextPressure: () => ({}),
      },
    });
    await dispatchSessionEvent(
      session,
      { type: "compaction/end", data: { turn: 1, compactionId: "c1" } },
      d,
      runtime,
    );
    const log = await readFile(
      join("/tmp/vcc-brain-dsh-test-state", "context-log", `${session.id}.log`),
      "utf8",
    );
    const receipt = JSON.parse(log.trim().split("\n").pop() as string) as { engine: string };
    expect(receipt.engine).toBe("unknown");
  });

  test("failed compaction arms the backoff and skips the receipt", async () => {
    // Isolated state dir: arming now persists a disk record, which must
    // not leak into later tests hydrating the shared dir.
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-events-"));
    try {
      const runtime = createDshRuntime();
      const d = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 5000 }),
          contextPressure: () => ({}),
        },
      });
      // Seed an estimate first so the failure has something to arm against.
      sessionRuntime(runtime, session.id).lastEstimate = 4000;
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c1", error: "boom" } },
        d,
        runtime,
      );
      const entry = sessionRuntime(runtime, session.id);
      expect(entry.lastCompactionFailure).toEqual({ at: expect.any(Number), estimate: 4000 });
      expect(entry.pendingCompaction).toBe(null);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("failed compaction persists the backoff to disk", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-events-"));
    try {
      const runtime = createDshRuntime();
      const d = deps({ stateDirectory });
      sessionRuntime(runtime, session.id).lastEstimate = 4000;
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c1", error: "boom" } },
        d,
        runtime,
      );
      const stored = await failureBackoffGet(stateDirectory, session.id);
      expect(stored.ok).toBe(true);
      expect(stored.ok && stored.value?.estimate).toBe(4000);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("successful compaction clears the persisted backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-events-"));
    try {
      const runtime = createDshRuntime();
      const d = deps({ stateDirectory });
      sessionRuntime(runtime, session.id).lastEstimate = 4000;
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c1", error: "boom" } },
        d,
        runtime,
      );
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c2" } },
        d,
        runtime,
      );
      expect(sessionRuntime(runtime, session.id).lastCompactionFailure).toBeNull();
      const stored = await failureBackoffGet(stateDirectory, session.id);
      expect(stored.ok).toBe(true);
      expect(stored.ok && stored.value).toBeNull();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("ignores cache-step receipts during hydration while reading them from disk", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-events-cache-step-"));
    try {
      const logRoot = join(stateDirectory, "context-log");
      await appendReceipt(logRoot, session.id, {
        kind: "cache-step",
        harness: "dsh",
        source: "live",
        sessionId: session.id,
        seq: 12,
        at: "2026-12-23T15:00:00.000Z",
        endedAtMs: 1_796_000_000_000,
        modelKey: "p/m",
        input: 100,
        cacheRead: 500,
        cacheWrite: null,
        costUsd: null,
        sameModel: true,
        systemChanged: false,
        toolsChanged: false,
        prefixCommonTokensEst: 500,
        prefixTotalTokensEst: 600,
        msSincePrevStep: 2000,
        cacheTtlMs: null,
      });
      await appendReceipt(logRoot, session.id, {
        kind: "trim",
        trigger: "ratio",
        at: "2026-12-23T15:01:00.000Z",
        tokens: 50_000,
        removed: 10_000,
        omissions: 1,
      });

      const read = await readReceipts(logRoot, session.id);
      expect(read.ok && read.value.filter(receipt => receipt.kind === "cache-step")).toHaveLength(
        1,
      );

      const after = createDshRuntime();
      await ensureSessionHydrated(stateDirectory, after, session.id);
      expect(sessionRuntime(after, session.id).triggerState.fired).toEqual({ ratio: 50_000 });
      expect(sessionRuntime(after, session.id).lastCompactionFailure).toBeNull();
      expect(after.refusals.has(session.id)).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("failure backoff hydrates from disk on first touch", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-events-"));
    try {
      const before = createDshRuntime();
      const d = deps({ stateDirectory });
      sessionRuntime(before, session.id).lastEstimate = 4000;
      await dispatchSessionEvent(
        session,
        { type: "compaction/end", data: { turn: 1, compactionId: "c1", error: "boom" } },
        d,
        before,
      );

      // A restart wipes memory but not the disk record.
      const after = createDshRuntime();
      await ensureSessionHydrated(stateDirectory, after, session.id);
      expect(sessionRuntime(after, session.id).lastCompactionFailure).toEqual({
        at: expect.any(Number),
        estimate: 4000,
      });
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  function completedTurn() {
    return { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } };
  }

  function metered(totalTokens: number, contextWindow?: number) {
    return {
      measure: () => ({ totalTokens }),
      contextPressure: () => (contextWindow === undefined ? {} : { contextWindow }),
    };
  }

  test("ratio pressure stashes intent even with compactOnComplete off", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: false,
        ratio: 0.5,
      },
      tokenMeter: metered(100000, 100000),
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction).toEqual({
      cause: "ratio",
      estimate: 100000,
      at: expect.any(Number),
    });
  });

  test("pressure cause wins when both pressure and floor fire", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: true,
        compactFloorTokens: 1000,
        ratio: 0.5,
      },
      tokenMeter: metered(100000, 100000),
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction?.cause).toBe("ratio");
  });

  test("task-complete still fires below ratio when the floor is met", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: true,
        compactFloorTokens: 1000,
        ratio: 0.8,
      },
      tokenMeter: metered(50000, 100000),
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction?.cause).toBe("task-complete");
  });

  test("disabled config stashes nothing on a completed turn", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      tokenMeter: metered(100000, 100000),
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction).toBe(null);
  });

  test("a missing meter skips evaluation without stashing or throwing", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: true,
        compactFloorTokens: 0,
      },
      tokenMeter: undefined,
      meterForSession: () => null,
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction).toBe(null);
  });

  test("a per-session meter covers a missing profile meter", async () => {
    const runtime = createDshRuntime();
    const d = deps({
      config: {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: true,
        compactFloorTokens: 1000,
        ratio: 0.8,
      },
      tokenMeter: undefined,
      meterForSession: () => metered(50000, 100000),
    });
    await dispatchSessionEvent(session, completedTurn(), d, runtime);
    expect(sessionRuntime(runtime, session.id).pendingCompaction?.cause).toBe("task-complete");
  });
});

describe("Phase 3C coexistence pressure stand-down and cause cleanup", () => {
  function enabledMetered(totalTokens: number, contextWindow: number) {
    return {
      measure: () => ({ totalTokens }),
      contextPressure: () => ({ contextWindow }),
    };
  }

  test("observed dsh-compaction-vcc summary stands down ratio/hard-cap pressure and keeps task-complete", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-vcc-standdown-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-vcc-summary";
      const rawSession = { id: sessionId };
      const summaryDeps = deps({
        config: {
          ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
          enabled: true,
          compactOnComplete: true,
          compactFloorTokens: 32000,
          ratio: 0.5,
          hardCapTokens: 80000,
        },
        stateDirectory,
        tokenMeter: enabledMetered(90000, 100000),
      });

      await dispatchSessionEvent(
        rawSession,
        {
          type: "compaction/summary",
          data: { provider: "dsh-compaction-vcc", model: "vcc-compiler" },
        },
        summaryDeps,
        runtime,
      );
      expect(sessionRuntime(runtime, sessionId).vccBackendSeen).toBe(true);

      await dispatchSessionEvent(
        rawSession,
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        summaryDeps,
        runtime,
      );
      expect(sessionRuntime(runtime, sessionId).pendingCompaction?.cause).toBe("task-complete");

      // Above ratio but below task-complete floor: nothing stashed.
      const secondRuntime = createDshRuntime();
      const secondSessionId = "s-vcc-nofloor";
      const secondSession = { id: secondSessionId };
      sessionRuntime(secondRuntime, secondSessionId).vccBackendSeen = true;
      const belowFloor = deps({
        config: {
          ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
          enabled: true,
          compactOnComplete: true,
          compactFloorTokens: 95000,
          ratio: 0.5,
          hardCapTokens: 80000,
        },
        stateDirectory,
        tokenMeter: enabledMetered(90000, 100000),
      });
      await dispatchSessionEvent(
        secondSession,
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        belowFloor,
        secondRuntime,
      );
      expect(sessionRuntime(secondRuntime, secondSessionId).pendingCompaction).toBe(null);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("backstop without VCC backend still stashes ratio and hard-cap pressure", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-backstop-pressure-"));
    try {
      const backstopDeps = deps({
        config: {
          ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
          enabled: true,
          compactOnComplete: false,
          ratio: 0.5,
          hardCapTokens: 80000,
        },
        stateDirectory,
        tokenMeter: enabledMetered(90000, 100000),
      });
      const ratioRuntime = createDshRuntime();
      await dispatchSessionEvent(
        { id: "s-backstop-ratio" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        backstopDeps,
        ratioRuntime,
      );
      expect(sessionRuntime(ratioRuntime, "s-backstop-ratio").pendingCompaction?.cause).toBe(
        "ratio",
      );
      expect(sessionRuntime(ratioRuntime, "s-backstop-ratio").vccBackendSeen).toBe(false);

      const hardCapDeps = deps({
        ...backstopDeps,
        config: { ...backstopDeps.config, ratio: 0.99, hardCapTokens: 80000 },
      });
      const capRuntime = createDshRuntime();
      await dispatchSessionEvent(
        { id: "s-backstop-cap" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        hardCapDeps,
        capRuntime,
      );
      expect(sessionRuntime(capRuntime, "s-backstop-cap").pendingCompaction?.cause).toBe(
        "hard-cap",
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("compaction/end clears pendingCauses on disabled config and on error branch", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-end-cleanup-"));
    try {
      const disabledRuntime = createDshRuntime();
      const disabledId = "s-end-disabled";
      const disabledDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: false },
        stateDirectory,
      });
      runtimeSeed(disabledRuntime, disabledId);
      await dispatchSessionEvent(
        { id: disabledId },
        { type: "compaction/end", data: { turn: 1, compactionId: "c1" } },
        disabledDeps,
        disabledRuntime,
      );
      expect(disabledRuntime.pendingCauses.has(disabledId)).toBe(false);
      expect(existsSync(join(stateDirectory, "context-log", `${disabledId}.log`))).toBe(false);

      const errorRuntime = createDshRuntime();
      const errorId = "s-end-error";
      const errorDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
      });
      sessionRuntime(errorRuntime, errorId).lastEstimate = 4000;
      runtimeSeed(errorRuntime, errorId);
      await dispatchSessionEvent(
        { id: errorId },
        { type: "compaction/end", data: { turn: 1, compactionId: "c2", error: "boom" } },
        errorDeps,
        errorRuntime,
      );
      expect(errorRuntime.pendingCauses.has(errorId)).toBe(false);
      expect(existsSync(join(stateDirectory, "context-log", `${errorId}.log`))).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  function runtimeSeed(runtime: ReturnType<typeof createDshRuntime>, sessionId: string): void {
    runtime.pendingCauses.set(sessionId, {
      cause: "task-complete",
      estimate: 40000,
      at: Date.now(),
    });
  }

  test("/compact No compactable history yet leaves no cause so later manual cut gets manual trigger", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-nohistory-cause-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-no-history";
      const rawSession = { id: sessionId };
      const now = Date.now();
      const meter = enabledMetered(5000, 100000);
      const eventsDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: meter,
      });
      const execute = vi.fn(async () => ({
        result: { kind: "success", text: "No compactable history yet." },
      }));
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };

      const fired = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          ...eventsDeps,
          compaction: undefined,
          compactionForAgent: () => null,
          commands: { execute },
        },
        runtime,
        now,
        { isIdleCaller: true },
      );

      expect(fired).toBe(false);
      expect(session.pendingCompaction).toBe(null);
      expect(runtime.pendingCauses.has(sessionId)).toBe(false);
      expect(session.lastCompactionFailure).toBe(null);

      await dispatchSessionEvent(
        rawSession,
        { type: "compaction/summary", data: { provider: "deepseek-chat", model: "chat-model" } },
        eventsDeps,
        runtime,
      );
      await dispatchSessionEvent(
        rawSession,
        { type: "compaction/end", data: { turn: 1, compactionId: "manual-1" } },
        eventsDeps,
        runtime,
      );

      const log = await readFile(join(stateDirectory, "context-log", `${sessionId}.log`), "utf8");
      const receipt = JSON.parse(log.trim().split("\n").pop() as string) as {
        trigger: string;
        engine: string;
      };
      expect(receipt.trigger).toBe("manual");
      expect(receipt.engine).toBe("shaped");
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("detached compaction/end during compactNow still writes task-complete vcc receipt and cleans causes", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-now-receipt-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-now-receipt";
      const rawSession = { id: sessionId };
      const now = Date.now();
      const eventsDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: enabledMetered(8000, 100000),
      });
      const compactIfNeeded = vi.fn(async () => null);
      // Mirrors host session/event post-commit feed: listeners dispatched
      // detached (not awaited by session.append / compactNow).
      const compactNow = vi.fn(async () => {
        void dispatchSessionEvent(
          rawSession,
          {
            type: "compaction/summary",
            data: { provider: "dsh-compaction-vcc", model: "vcc-compiler" },
          },
          eventsDeps,
          runtime,
        );
        void dispatchSessionEvent(
          rawSession,
          { type: "compaction/end", data: { turn: 1, compactionId: "c-now" } },
          eventsDeps,
          runtime,
        );
        return { summarySeq: 7, shadowedSeqs: [1, 2] };
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };

      const compaction = { compactIfNeeded, compactNow };
      const fired = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          ...eventsDeps,
          compaction,
        },
        runtime,
        now,
        { isIdleCaller: true },
      );

      expect(fired).toBe(true);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(compactIfNeeded).not.toHaveBeenCalled();
      expect(session.pendingCompaction).toBe(null);
      expect(session.compactionInFlight).toBe(false);

      const logPath = join(stateDirectory, "context-log", `${sessionId}.log`);
      await vi.waitFor(async () => {
        const content = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
        expect(content.trim()).not.toBe("");
      });
      const log = await readFile(logPath, "utf8");
      const receipt = JSON.parse(log.trim().split("\n").pop() as string) as {
        trigger: string;
        engine: string;
      };
      expect(receipt.trigger).toBe("task-complete");
      expect(receipt.engine).toBe("vcc");
      expect(runtime.pendingCauses.size).toBe(0);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("non-fault cancel emitting error compaction/end mid-attempt records zero failure backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-now-cancel-race-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-now-cancel-race";
      const rawSession = { id: sessionId };
      const now = Date.now();
      const eventsDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: enabledMetered(8000, 100000),
      });
      // Mirrors host compactSurfaceRegion: appends compaction/end with error
      // BEFORE compactNow converts the rejection to code "cancelled", and
      // session/event listeners run detached (not awaited).
      const compactNow = vi.fn(async () => {
        void dispatchSessionEvent(
          rawSession,
          {
            type: "compaction/end",
            data: {
              turn: 1,
              compactionId: "c-cancel-race",
              error: "AbortError: manual compaction was cancelled",
            },
          },
          eventsDeps,
          runtime,
        );
        throw Object.assign(new Error("manual compaction was cancelled"), { code: "cancelled" });
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
      session.lastEstimate = 40000;

      const compaction = { compactIfNeeded: vi.fn(async () => null), compactNow };
      const fired = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          ...eventsDeps,
          compaction,
        },
        runtime,
        now,
        { isIdleCaller: true },
      );
      // Let any late async failure-backoff write from detached handler settle.
      await new Promise(resolve => setTimeout(resolve, 40));

      expect(fired).toBe(false);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(session.pendingCompaction).toBe(null);
      expect(session.compactionInFlight).toBe(false);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.lastCompactionFailure).toBe(null);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value).toBeNull();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("real fault emitting error compaction/end mid-compactNow still arms failure backoff once", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-now-fault-race-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-now-fault-race";
      const rawSession = { id: sessionId };
      const now = Date.now();
      const eventsDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: enabledMetered(8000, 100000),
      });
      const compactNow = vi.fn(async () => {
        void dispatchSessionEvent(
          rawSession,
          {
            type: "compaction/end",
            data: {
              turn: 1,
              compactionId: "c-fault-race",
              error: "Error: summary provider unavailable",
            },
          },
          eventsDeps,
          runtime,
        );
        throw Object.assign(new Error("summary provider unavailable"), { code: "summary" });
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
      session.lastEstimate = 40000;

      const compaction = { compactIfNeeded: vi.fn(async () => null), compactNow };
      const fired = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          ...eventsDeps,
          compaction,
        },
        runtime,
        now,
        { isIdleCaller: true },
      );
      await new Promise(resolve => setTimeout(resolve, 40));

      expect(fired).toBe(false);
      expect(session.pendingCompaction).toBe(null);
      expect(session.compactionInFlight).toBe(false);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.lastCompactionFailure?.estimate).toBe(40000);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value?.estimate).toBe(40000);
      // Error compaction/end writes no success receipt.
      expect(existsSync(join(stateDirectory, "context-log", `${sessionId}.log`))).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("non-throwing compactNow after error compaction/end still records failure backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-now-resolved-error-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-now-resolved-error";
      const rawSession = { id: sessionId };
      const now = Date.now();
      const eventsDeps = deps({
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
        stateDirectory,
        tokenMeter: enabledMetered(8000, 100000),
      });
      const compactNow = vi.fn(async () => {
        void dispatchSessionEvent(
          rawSession,
          {
            type: "compaction/end",
            data: {
              turn: 1,
              compactionId: "c-resolved-error",
              error: "Error: flush failed",
            },
          },
          eventsDeps,
          runtime,
        );
        await new Promise(resolve => setTimeout(resolve, 5));
        return null;
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
      session.lastEstimate = 40000;

      const compaction = { compactIfNeeded: vi.fn(async () => null), compactNow };
      const fired = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          ...eventsDeps,
          compaction,
        },
        runtime,
        now,
        { isIdleCaller: true },
      );
      await new Promise(resolve => setTimeout(resolve, 40));

      expect(fired).toBe(false);
      expect(session.pendingCompaction).toBe(null);
      expect(session.compactionInFlight).toBe(false);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.lastCompactionFailure?.estimate).toBe(40000);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value?.estimate).toBe(40000);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});

async function readContextReceipts(stateDirectory: string, sessionId: string) {
  const result = await readReceipts(join(stateDirectory, "context-log"), sessionId);
  expect(result.ok).toBe(true);
  return result.ok ? result.value : [];
}

describe("turn/end active tool-result pruning", () => {
  const pruningConfig = {
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    enabled: true,
    ratio: 0.5,
    hardCapTokens: 950000,
    compactOnComplete: false,
    compactFloorTokens: 1000,
    pruneToolResults: true,
    pruneThresholdRatio: 0.4,
    pruneFloorTokens: 16000,
  };

  test("prunes below pressure and evaluates compaction triggers on post-prune tokens", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-ev-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-relieves";
    try {
      let currentTokens = 120000;
      const pruneSession = vi.fn((_session: unknown) => {
        currentTokens = 70000;
        return {
          pruned: [
            {
              originalSeq: 2,
              replacementSeq: 9,
              callId: "c1",
              charsBefore: 20000,
              charsAfter: 1000,
            },
          ],
          charsRemoved: 19000,
        };
      });
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: currentTokens }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        toolResultPruner: { pruneSession },
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).toHaveBeenCalledTimes(1);
      const session = sessionRuntime(runtime, sessionId);
      expect(session.lastEstimate).toBe(70000);
      expect(session.pendingCompaction).toBe(null);
      const receipts = await readContextReceipts(stateDirectory, sessionId);
      const pruneReceipts = receipts.filter(receipt => receipt.kind === "prune");
      expect(pruneReceipts).toEqual([
        {
          kind: "prune",
          trigger: "threshold",
          at: expect.any(String),
          tokens: 120000,
          removed: 50000,
          pruned: 1,
          charsRemoved: 19000,
        },
      ]);
      expect(receipts.some(receipt => receipt.kind === "compact")).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("pruneToolResults false (default) leaves pressure stashing unchanged", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-off-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-off";
    try {
      const pruneSession = vi.fn();
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: { ...pruningConfig, pruneToolResults: false },
        toolResultPruner: { pruneSession },
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).not.toHaveBeenCalled();
      const session = sessionRuntime(runtime, sessionId);
      expect(session.lastEstimate).toBe(120000);
      expect(session.pendingCompaction?.cause).toBe("ratio");
      const receipts = await readContextReceipts(stateDirectory, sessionId);
      expect(receipts.some(receipt => receipt.kind === "prune")).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("active pruning still runs in dsh-compaction-vcc coexistence while request pressure stands down", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-coex-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-coex";
    try {
      sessionRuntime(runtime, sessionId).vccBackendSeen = true;
      let currentTokens = 120000;
      const pruneSession = vi.fn(() => {
        currentTokens = 105000;
        return {
          pruned: [
            {
              originalSeq: 3,
              replacementSeq: 10,
              callId: "c2",
              charsBefore: 12000,
              charsAfter: 5000,
            },
          ],
          charsRemoved: 7000,
        };
      });
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: currentTokens }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        toolResultPruner: { pruneSession },
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).toHaveBeenCalledTimes(1);
      expect(sessionRuntime(runtime, sessionId).lastEstimate).toBe(105000);
      expect(sessionRuntime(runtime, sessionId).pendingCompaction).toBe(null);
      const receipts = await readContextReceipts(stateDirectory, sessionId);
      expect(receipts.filter(receipt => receipt.kind === "prune")).toHaveLength(1);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("active pruning stays off without an initialized Brain and writes the refusal receipt", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-nobrain-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-nobrain";
    try {
      const pruneSession = vi.fn();
      const overrides = {
        stateDirectory,
        isBrainAvailable: () => false,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        toolResultPruner: { pruneSession },
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).not.toHaveBeenCalled();
      const receipts = await readContextReceipts(stateDirectory, sessionId);
      expect(receipts.some(receipt => receipt.kind === "refusal")).toBe(true);
      expect(receipts.some(receipt => receipt.kind === "prune")).toBe(false);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("active pruning skips non-completed turns and disabled context management", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-gates-"));
    const runtime = createDshRuntime();
    try {
      const pruneSession = vi.fn();
      const base = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        toolResultPruner: { pruneSession },
      };
      await dispatchSessionEvent(
        { id: "s-err" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "error" } } },
        deps(base),
        runtime,
      );
      const disabled = {
        ...base,
        config: { ...pruningConfig, enabled: false },
      };
      await dispatchSessionEvent(
        { id: "s-disabled" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(disabled),
        runtime,
      );
      expect(pruneSession).not.toHaveBeenCalled();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("pruner miss leaves trigger evaluation and lastEstimate working normally", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-miss-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-miss";
    try {
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        prunerForSession: () => null,
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      const session = sessionRuntime(runtime, sessionId);
      expect(session.lastEstimate).toBe(120000);
      expect(session.pendingCompaction?.cause).toBe("ratio");
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("prune runs after the session/event publication boundary so session.append is never reentered", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-pub-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-pub";
    let publicationOpen = false;
    const appended: string[] = [];
    try {
      const fakeSession = {
        id: sessionId,
        append: (type: string) => {
          if (publicationOpen) throw new Error("reentrant append rejected");
          appended.push(type);
          return { seq: appended.length, type };
        },
      };
      const pruner = {
        pruneSession: (session: unknown) => {
          (session as { append: (type: string) => unknown }).append("compaction/prune");
          (session as { append: (type: string) => unknown }).append("tool/result");
          return {
            pruned: [
              {
                originalSeq: 2,
                replacementSeq: 12,
                callId: "c9",
                charsBefore: 10000,
                charsAfter: 2000,
              },
            ],
            charsRemoved: 8000,
          };
        },
      };
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const mockContext = {
        on: (event: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(event, handler);
        },
      };
      registerSessionObservers(
        mockContext as unknown as Context,
        deps({
          stateDirectory,
          tokenMeter: {
            measure: () => ({ totalTokens: 120000 }),
            contextPressure: () => ({ contextWindow: 200000 }),
          },
          config: pruningConfig,
          toolResultPruner: pruner,
        }),
        runtime,
        null,
      );

      // Mirror host session.append: publish synchronously inside an open publication boundary.
      publicationOpen = true;
      try {
        handlers.get("session/event")?.(fakeSession, {
          type: "turn/end",
          seq: 50,
          data: { turn: 1, reason: { kind: "completed" } },
        });
      } finally {
        publicationOpen = false;
      }
      const pendingStash = sessionRuntime(runtime, sessionId).triggerStashInFlight;
      expect(pendingStash).toBeInstanceOf(Promise);
      await pendingStash;
      expect(appended).toEqual(["compaction/prune", "tool/result"]);
      const receipts = await readContextReceipts(stateDirectory, sessionId);
      expect(receipts.filter(receipt => receipt.kind === "prune")).toHaveLength(1);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("hydration ignores prune receipts without seeding compaction fired markers", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-hyd-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-hydrate";
    try {
      await appendReceipt(join(stateDirectory, "context-log"), sessionId, {
        kind: "prune",
        trigger: "threshold",
        at: new Date().toISOString(),
        tokens: 120000,
        removed: 50000,
        pruned: 1,
        charsRemoved: 19000,
      });
      await ensureSessionHydrated(stateDirectory, runtime, sessionId);
      expect(sessionRuntime(runtime, sessionId).triggerState.fired).toEqual({});
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("prunerForSession resolver takes precedence over static toolResultPruner dep", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-prio-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-prio";
    try {
      const viaResolver = vi.fn(() => ({ pruned: [], charsRemoved: 0 }));
      const viaStatic = vi.fn(() => ({ pruned: [], charsRemoved: 0 }));
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: pruningConfig,
        prunerForSession: () => ({ pruneSession: viaResolver }),
        toolResultPruner: { pruneSession: viaStatic },
      };
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(viaResolver).toHaveBeenCalledTimes(1);
      expect(viaStatic).not.toHaveBeenCalled();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("prune receipt write failure reports via prune failure kind once and keeps committed post-prune state", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-rcptfail-ev-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-rcptfail";
    try {
      await writeFile(join(stateDirectory, "context-log"), "not-a-directory");
      const reportReceiptFailure = vi.fn();
      let currentTokens = 120000;
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps({
          stateDirectory,
          reportReceiptFailure,
          tokenMeter: {
            measure: () => ({ totalTokens: currentTokens }),
            contextPressure: () => ({ contextWindow: 200000 }),
          },
          config: pruningConfig,
          toolResultPruner: {
            pruneSession: () => {
              currentTokens = 80000;
              return {
                pruned: [
                  {
                    originalSeq: 2,
                    replacementSeq: 9,
                    callId: "c1",
                    charsBefore: 10000,
                    charsAfter: 1000,
                  },
                ],
                charsRemoved: 9000,
              };
            },
          },
        }),
        runtime,
      );
      const session = sessionRuntime(runtime, sessionId);
      expect(session.lastEstimate).toBe(80000);
      expect(session.lastPruneTokens).toBe(120000);
      expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
      expect(reportReceiptFailure).toHaveBeenCalledWith(sessionId, "prune");
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});

describe("active pruning compaction-reset invariant", () => {
  test("a non-error compaction/end clears lastPruneTokens so post-cut surface can be pruned again", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-reset-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-comp-reset";
    try {
      const session = sessionRuntime(runtime, sessionId);
      session.lastPruneTokens = 120000;
      const pruneSession = vi.fn(() => ({
        pruned: [
          { originalSeq: 2, replacementSeq: 9, callId: "c1", charsBefore: 10000, charsAfter: 1000 },
        ],
        charsRemoved: 9000,
      }));
      const overrides = {
        stateDirectory,
        tokenMeter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: {
          ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
          enabled: true,
          compactOnComplete: false,
          pruneToolResults: true,
          pruneThresholdRatio: 0.4,
          pruneFloorTokens: 16000,
        },
        toolResultPruner: { pruneSession },
      };
      // Still inside PRUNE_RETRY_GROWTH_TOKENS of lastPruneTokens: skipped.
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).not.toHaveBeenCalled();

      // A non-error compaction cut lands and resets the prune growth baseline.
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "compaction/end", data: { summarySeq: 8 } },
        deps(overrides),
        runtime,
      );
      expect(session.lastPruneTokens).toBe(null);

      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } },
        deps(overrides),
        runtime,
      );
      expect(pruneSession).toHaveBeenCalledTimes(1);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});

describe("DSH compaction receipt parity and compactable-span floor", () => {
  test("task-complete receipt summarized uses captured pending dispatch estimate despite later fired mutation", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-receipt-snapshot-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-receipt-snapshot";
      const rawSession = { id: sessionId };
      let currentTokens = 120000;
      const meter = {
        measure: () => {
          if (currentTokens === 45000) {
            // Simulate a later turn/end updating live fired while the cut's
            // compaction/end handler is mid-flight.
            sessionRuntime(runtime, sessionId).triggerState = {
              fired: { "task-complete": 135000 },
            };
          }
          return { totalTokens: currentTokens };
        },
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      const config = {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactFloorTokens: 32000,
      };
      const eventsDeps = deps({ config, stateDirectory, tokenMeter: meter });
      await dispatchSessionEvent(
        rawSession,
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        eventsDeps,
        runtime,
      );
      const logPath = join(stateDirectory, "context-log", `${sessionId}.log`);
      const compactNow = vi.fn(async () => {
        currentTokens = 45000;
        void dispatchSessionEvent(
          rawSession,
          { type: "compaction/end", data: { turn: null, compactionId: "c-snap" } },
          eventsDeps,
          runtime,
        );
        return { summarySeq: 1 };
      });
      await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          config,
          stateDirectory,
          isBrainAvailable: () => true,
          reportReceiptFailure: () => undefined,
          compaction: { compactIfNeeded: async () => null, compactNow } as never,
        },
        runtime,
        Date.now(),
        { isIdleCaller: true },
      );
      await vi.waitFor(async () => {
        const content = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
        expect(content).toContain('"kind":"compact"');
      });
      const log = await readFile(logPath, "utf8");
      const receipt = JSON.parse(log.trim().split("\n").pop() as string) as {
        summarized: number;
      };
      expect(receipt.summarized).toBe(120000);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("task-complete receipt summarized uses dispatch estimate and hydrates live fired parity", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-receipt-parity-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "s-receipt-parity";
      const rawSession = { id: sessionId };
      let currentTokens = 120000;
      const meter = {
        measure: () => ({ totalTokens: currentTokens }),
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      const config = {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactOnComplete: true,
        compactFloorTokens: 32000,
      };
      const eventsDeps = deps({ config, stateDirectory, tokenMeter: meter });
      sessionRuntime(runtime, sessionId).vccBackendSeen = true;

      await dispatchSessionEvent(
        rawSession,
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        eventsDeps,
        runtime,
      );
      expect(sessionRuntime(runtime, sessionId).pendingCompaction?.estimate).toBe(120000);
      expect(sessionRuntime(runtime, sessionId).triggerState.fired["task-complete"]).toBe(120000);

      const logPath = join(stateDirectory, "context-log", `${sessionId}.log`);
      const compactNow = vi.fn(async () => {
        currentTokens = 45000;
        void dispatchSessionEvent(
          rawSession,
          {
            type: "compaction/summary",
            data: { provider: "dsh-compaction-vcc", model: "vcc-compiler" },
          },
          eventsDeps,
          runtime,
        );
        void dispatchSessionEvent(
          rawSession,
          { type: "compaction/end", data: { turn: null, compactionId: "c1" } },
          eventsDeps,
          runtime,
        );
        return { summarySeq: 1 };
      });
      const now = Date.now();
      const enforced = await maybeEnforceCompaction(
        { agent: { session: rawSession }, signal: new AbortController().signal },
        {
          config,
          stateDirectory,
          isBrainAvailable: () => true,
          reportReceiptFailure: () => undefined,
          compaction: { compactIfNeeded: async () => null, compactNow } as never,
        },
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(enforced).toBe(true);

      await vi.waitFor(async () => {
        const content = existsSync(logPath) ? await readFile(logPath, "utf8") : "";
        expect(content).toContain('"kind":"compact"');
      });
      const log = await readFile(logPath, "utf8");
      const compactReceipt = log
        .trim()
        .split("\n")
        .map(line => JSON.parse(line) as { kind: string; trigger?: string; summarized: number })
        .filter(receipt => receipt.kind === "compact")
        .pop() as { trigger: string; summarized: number };
      expect(compactReceipt.trigger).toBe("task-complete");
      expect(compactReceipt.summarized).toBe(120000);
      // Post-cut measurement still refreshes the session surface estimate cache.
      expect(sessionRuntime(runtime, sessionId).lastEstimate).toBe(45000);

      const freshRuntime = createDshRuntime();
      await ensureSessionHydrated(stateDirectory, freshRuntime, sessionId);
      expect(sessionRuntime(freshRuntime, sessionId).triggerState.fired["task-complete"]).toBe(
        sessionRuntime(runtime, sessionId).triggerState.fired["task-complete"],
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("task-complete skips stashing when estimated compactable span is below the floor", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-span-floor-"));
    try {
      const config = {
        ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
        enabled: true,
        compactFloorTokens: 20000,
        compactTailReserveTokens: 20000,
        compactMinSpanTokens: 8000,
      };
      // Total 47,781 above floor; outside the 20,000 tail reserve only 1,000
      // non-head tokens remain (plus a 26,781 head node).
      const tinyPrefixMeter = {
        measure: () => ({
          totalTokens: 47781,
          nodes: [
            { seq: 1, tokens: 26781 },
            { seq: 2, tokens: 1000 },
            { seq: 3, tokens: 20000 },
          ],
        }),
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      const tinyRuntime = createDshRuntime();
      await dispatchSessionEvent(
        { id: "s-tiny-span" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps({ config, stateDirectory, tokenMeter: tinyPrefixMeter }),
        tinyRuntime,
      );
      expect(sessionRuntime(tinyRuntime, "s-tiny-span").pendingCompaction).toBe(null);

      // Fallback without node pricing: total 23,000 minus 20,000 reserve = 3,000 < 8,000.
      const coarseRuntime = createDshRuntime();
      const coarseMeter = {
        measure: () => ({ totalTokens: 23000 }),
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      await dispatchSessionEvent(
        { id: "s-coarse-tiny" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps({ config, stateDirectory, tokenMeter: coarseMeter }),
        coarseRuntime,
      );
      expect(sessionRuntime(coarseRuntime, "s-coarse-tiny").pendingCompaction).toBe(null);

      // Same coarse total with a lower span floor stashes normally.
      const allowedRuntime = createDshRuntime();
      await dispatchSessionEvent(
        { id: "s-coarse-allowed" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps({
          config: { ...config, compactMinSpanTokens: 2000 },
          stateDirectory,
          tokenMeter: coarseMeter,
        }),
        allowedRuntime,
      );
      expect(sessionRuntime(allowedRuntime, "s-coarse-allowed").pendingCompaction?.cause).toBe(
        "task-complete",
      );

      // Node-priced prefix with an ample 20,000-token unretained span still stashes.
      const wideRuntime = createDshRuntime();
      const wideMeter = {
        measure: () => ({
          totalTokens: 47781,
          nodes: [
            { seq: 1, tokens: 7781 },
            { seq: 2, tokens: 20000 },
            { seq: 3, tokens: 20000 },
          ],
        }),
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      await dispatchSessionEvent(
        { id: "s-wide-span" },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps({ config, stateDirectory, tokenMeter: wideMeter }),
        wideRuntime,
      );
      expect(sessionRuntime(wideRuntime, "s-wide-span").pendingCompaction?.cause).toBe(
        "task-complete",
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});
