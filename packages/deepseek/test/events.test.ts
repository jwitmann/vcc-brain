import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { failureBackoffGet } from "@jwitmann/vcc-brain-core/context/failure-backoff";
import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { dispatchSessionEvent, type EventsDeps } from "../src/events.ts";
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
    runtime.pendingCauses.set(sessionId, { cause: "task-complete", at: Date.now() });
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
