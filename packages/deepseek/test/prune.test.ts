import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

const coreMocks = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
  stateDirectory: "",
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: coreMocks.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: coreMocks.renderPreamble,
}));
vi.mock("@jwitmann/vcc-brain-core/memory/roots", async importOriginal => {
  const actual = await importOriginal<typeof import("@jwitmann/vcc-brain-core/memory/roots")>();
  return {
    ...actual,
    resolveStateDirectory: () => coreMocks.stateDirectory,
  };
});

import type { Context } from "@deepseek-ai/cordis";
import { failureBackoffGet } from "@jwitmann/vcc-brain-core/context/failure-backoff";

import { type ContextManagementConfig, DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { apply } from "../src/index.ts";
import {
  isToolResultPrunerLike,
  maybePruneToolResults,
  type ToolResultPrunerLike,
} from "../src/prune.ts";
import {
  createDshRuntime,
  type DshDeps,
  type DshRuntime,
  FAILED_COMPACTION_COOLDOWN_MS,
  sessionRuntime,
} from "../src/runtime.ts";

function pruningConfig(overrides: Partial<ContextManagementConfig> = {}): ContextManagementConfig {
  return {
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    enabled: true,
    ratio: 0.8,
    compactFloorTokens: 32000,
    pruneToolResults: true,
    pruneThresholdRatio: 0.4,
    pruneFloorTokens: 16000,
    ...overrides,
  };
}

function makeDeps(stateDirectory: string, overrides: Partial<DshDeps> = {}): DshDeps {
  return {
    stateDirectory,
    isBrainAvailable: () => true,
    reportReceiptFailure: vi.fn(),
    ...overrides,
  };
}

describe("isToolResultPrunerLike", () => {
  test("accepts objects with callable pruneSession and rejects others", () => {
    expect(isToolResultPrunerLike({ pruneSession: () => undefined })).toBe(true);
    expect(isToolResultPrunerLike(null)).toBe(false);
    expect(isToolResultPrunerLike(undefined)).toBe(false);
    expect(isToolResultPrunerLike({})).toBe(false);
    expect(isToolResultPrunerLike({ pruneSession: "nope" })).toBe(false);
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostile, "pruneSession", {
      get() {
        throw new Error("hostile getter");
      },
    });
    expect(isToolResultPrunerLike(hostile)).toBe(false);
  });
});

describe("maybePruneToolResults gate checks", () => {
  function runGateCheck(options: {
    readonly estimate: number;
    readonly window: number | null;
    readonly config?: ContextManagementConfig;
    readonly now?: number;
    readonly prepareSession?: (session: ReturnType<typeof sessionRuntime>) => void;
  }): {
    readonly result: ReturnType<typeof maybePruneToolResults>;
    readonly pruneSession: ReturnType<typeof vi.fn>;
  } {
    const runtime = createDshRuntime();
    const sessionId = "prune-gate";
    const session = sessionRuntime(runtime, sessionId);
    options.prepareSession?.(session);
    const pruneSession = vi.fn(() => ({ pruned: [], charsRemoved: 0 }));
    const result = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: options.config ?? pruningConfig(),
        pruner: { pruneSession },
        meter: {
          measure: () => ({ totalTokens: options.estimate }),
          contextPressure: () => ({ contextWindow: options.window ?? undefined }),
        },
        estimate: options.estimate,
        window: options.window,
        now: options.now ?? 100_000,
      },
      makeDeps("/unused-dsh-prune-gate"),
      runtime,
    );
    return { result, pruneSession };
  }

  test("requires pruneToolResults switch on", () => {
    const off = runGateCheck({
      estimate: 90000,
      window: 200000,
      config: pruningConfig({ pruneToolResults: false }),
    });
    expect(off.result).toBe(null);
    expect(off.pruneSession).not.toHaveBeenCalled();

    const on = runGateCheck({ estimate: 90000, window: 200000 });
    expect(on.result?.postEstimate).toBe(90000);
    expect(on.pruneSession).toHaveBeenCalledTimes(1);
  });

  test("threshold is max(pruneFloorTokens, floor(window * pruneThresholdRatio)) with window fallback", () => {
    // window 200k * 0.4 = 80k > floor 16k.
    expect(runGateCheck({ estimate: 79999, window: 200000 }).pruneSession).not.toHaveBeenCalled();
    expect(runGateCheck({ estimate: 80000, window: 200000 }).pruneSession).toHaveBeenCalledTimes(1);
    // window null falls back to floor 16k.
    expect(runGateCheck({ estimate: 15999, window: null }).pruneSession).not.toHaveBeenCalled();
    expect(runGateCheck({ estimate: 16000, window: null }).pruneSession).toHaveBeenCalledTimes(1);
    // window 10k * 0.4 = 4k < floor 16k: floor dominates.
    expect(runGateCheck({ estimate: 15999, window: 10000 }).pruneSession).not.toHaveBeenCalled();
    expect(runGateCheck({ estimate: 16000, window: 10000 }).pruneSession).toHaveBeenCalledTimes(1);
    expect(runGateCheck({ estimate: 0, window: null }).pruneSession).not.toHaveBeenCalled();
    expect(
      runGateCheck({ estimate: Number.NaN, window: 200000 }).pruneSession,
    ).not.toHaveBeenCalled();
  });

  test("single-flight and pending-compaction guards block pruning", () => {
    const guarded = runGateCheck({
      estimate: 90000,
      window: 200000,
      prepareSession: session => {
        session.pruneInFlight = true;
      },
    });
    expect(guarded.result).toBe(null);
    expect(guarded.pruneSession).not.toHaveBeenCalled();

    const duringCompaction = runGateCheck({
      estimate: 90000,
      window: 200000,
      prepareSession: session => {
        session.compactionInFlight = true;
      },
    });
    expect(duringCompaction.pruneSession).not.toHaveBeenCalled();

    const duringCompactNow = runGateCheck({
      estimate: 90000,
      window: 200000,
      prepareSession: session => {
        session.compactNowAttempt = { errorEndSeen: false };
      },
    });
    expect(duringCompactNow.pruneSession).not.toHaveBeenCalled();

    const stashed = runGateCheck({
      estimate: 90000,
      window: 200000,
      prepareSession: session => {
        session.pendingCompaction = { cause: "task-complete", estimate: 90000, at: 1000 };
      },
    });
    expect(stashed.pruneSession).not.toHaveBeenCalled();
  });

  test("requires 16,000 tokens of growth above lastPruneTokens before re-attempting", () => {
    const belowBand = runGateCheck({
      estimate: 80000 + 16000 - 1,
      window: 200000,
      prepareSession: session => {
        session.lastPruneTokens = 80000;
      },
    });
    expect(belowBand.result).toBe(null);
    expect(belowBand.pruneSession).not.toHaveBeenCalled();

    const atBand = runGateCheck({
      estimate: 80000 + 16000,
      window: 200000,
      prepareSession: session => {
        session.lastPruneTokens = 80000;
      },
    });
    expect(atBand.pruneSession).toHaveBeenCalledTimes(1);
  });

  test("suppresses failures during cooldown and requires token growth afterwards", () => {
    const failure = { at: 5000, estimate: 80000 };
    const duringCooldown = runGateCheck({
      estimate: 250000,
      window: 200000,
      now: 5000 + FAILED_COMPACTION_COOLDOWN_MS,
      prepareSession: session => {
        session.lastPruneFailure = { ...failure };
      },
    });
    expect(duringCooldown.pruneSession).not.toHaveBeenCalled();

    const pastCooldownLowGrowth = runGateCheck({
      estimate: 81000,
      window: 200000,
      now: 5000 + FAILED_COMPACTION_COOLDOWN_MS + 1,
      prepareSession: session => {
        session.lastPruneFailure = { ...failure };
      },
    });
    expect(pastCooldownLowGrowth.pruneSession).not.toHaveBeenCalled();

    const pastCooldownEnoughGrowth = runGateCheck({
      estimate: 120000,
      window: 200000,
      now: 5000 + FAILED_COMPACTION_COOLDOWN_MS + 1,
      prepareSession: session => {
        session.lastPruneFailure = { ...failure };
      },
    });
    expect(pastCooldownEnoughGrowth.pruneSession).toHaveBeenCalledTimes(1);
  });
});

describe("maybePruneToolResults", () => {
  test("calls bound pruneSession(session), remeasures via meter, and returns prune receipt payload without writing disk", () => {
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-1";
    const session = sessionRuntime(runtime, sessionId);
    session.lastPruneFailure = { at: 1, estimate: 1 };
    let postTokens = 120000;
    const sessionObj = { id: sessionId };
    let seenThis: unknown = null;
    const pruner: ToolResultPrunerLike = {
      pruneSession(sessionArg: unknown) {
        seenThis = this;
        expect(sessionArg).toBe(sessionObj);
        postTokens = 70000;
        return {
          pruned: [
            {
              originalSeq: 2,
              replacementSeq: 8,
              callId: "c1",
              charsBefore: 20000,
              charsAfter: 2000,
            },
          ],
          charsRemoved: 18000,
        };
      },
    };
    const meter = {
      measure: () => ({ totalTokens: postTokens }),
      contextPressure: () => ({ contextWindow: 200000 }),
    };
    const result = maybePruneToolResults(
      {
        session: sessionObj,
        sessionId,
        config: pruningConfig(),
        pruner,
        meter,
        estimate: 120000,
        window: 200000,
        now: 1700000000000,
      },
      makeDeps("/unused-dsh-prune-unit"),
      runtime,
    );
    expect(seenThis).toBe(pruner);
    expect(result).toEqual({
      postEstimate: 70000,
      receipt: {
        kind: "prune",
        trigger: "threshold",
        at: new Date(1700000000000).toISOString(),
        tokens: 120000,
        removed: 50000,
        pruned: 1,
        charsRemoved: 18000,
      },
    });
    expect(session.pruneInFlight).toBe(false);
    expect(session.lastPruneTokens).toBe(120000);
    expect(session.lastPruneFailure).toBe(null);
    expect(session.lastEstimate).toBe(null);
  });

  test("zero-prune passes return null receipt and suppress repeat passes until growth band", () => {
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-zero";
    const session = sessionRuntime(runtime, sessionId);
    const pruneSession = vi.fn(() => ({ pruned: [], charsRemoved: 0 }));
    const pruner = { pruneSession };
    const meter = {
      measure: () => ({ totalTokens: 120000 }),
      contextPressure: () => ({ contextWindow: 200000 }),
    };
    const first = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: pruningConfig(),
        pruner,
        meter,
        estimate: 120000,
        window: 200000,
        now: 1000,
      },
      makeDeps("/unused-dsh-prune-zero"),
      runtime,
    );
    expect(first).toEqual({ postEstimate: 120000, receipt: null });
    expect(session.lastPruneTokens).toBe(120000);
    const second = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: pruningConfig(),
        pruner,
        meter,
        estimate: 125000,
        window: 200000,
        now: 2000,
      },
      makeDeps("/unused-dsh-prune-zero"),
      runtime,
    );
    expect(second).toBe(null);
    expect(pruneSession).toHaveBeenCalledTimes(1);
  });

  test("returns null without side effects when pruner is null", () => {
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-null";
    const session = sessionRuntime(runtime, sessionId);
    const result = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: pruningConfig(),
        pruner: null,
        meter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        estimate: 120000,
        window: 200000,
        now: 1000,
      },
      makeDeps("/unused-dsh-prune-null"),
      runtime,
    );
    expect(result).toBe(null);
    expect(session.lastPruneTokens).toBe(null);
    expect(session.lastPruneFailure).toBe(null);
  });

  test("synchronous pruneSession throw arms in-memory backoff, returns null receipt, and never touches compaction backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-throw-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-throw";
    try {
      const session = sessionRuntime(runtime, sessionId);
      let currentTokens = 120000;
      const pruneSession = vi.fn(() => {
        currentTokens = 100000; // partial replacement already committed before throw
        throw new Error("session append rejected");
      });
      const meter = {
        measure: () => ({ totalTokens: currentTokens }),
        contextPressure: () => ({ contextWindow: 200000 }),
      };
      const result = maybePruneToolResults(
        {
          session: { id: sessionId },
          sessionId,
          config: pruningConfig(),
          pruner: { pruneSession },
          meter,
          estimate: 120000,
          window: 200000,
          now: 5000,
        },
        makeDeps(stateDirectory),
        runtime,
      );
      expect(result).toEqual({ postEstimate: 100000, receipt: null });
      expect(session.pruneInFlight).toBe(false);
      expect(session.lastPruneFailure).toEqual({ at: 5000, estimate: 120000 });
      expect(session.lastCompactionFailure).toBe(null);
      const backoff = await failureBackoffGet(stateDirectory, sessionId);
      expect(backoff.ok && backoff.value).toBe(null);

      // Immediate retry suppressed by failure cooldown.
      const retry = maybePruneToolResults(
        {
          session: { id: sessionId },
          sessionId,
          config: pruningConfig(),
          pruner: { pruneSession },
          meter,
          estimate: 110000,
          window: 200000,
          now: 6000,
        },
        makeDeps(stateDirectory),
        runtime,
      );
      expect(retry).toBe(null);
      expect(pruneSession).toHaveBeenCalledTimes(1);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("malformed pruneSession return is treated as a fault with null receipt", () => {
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-badret";
    const session = sessionRuntime(runtime, sessionId);
    const result = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: pruningConfig(),
        pruner: { pruneSession: () => ({ wrong: true }) },
        meter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        estimate: 120000,
        window: 200000,
        now: 5000,
      },
      makeDeps("/unused-dsh-prune-badret"),
      runtime,
    );
    expect(result).toEqual({ postEstimate: 120000, receipt: null });
    expect(session.lastPruneFailure).toEqual({ at: 5000, estimate: 120000 });
  });

  test("returns null without running pruner when generation is stale", () => {
    const runtime = createDshRuntime();
    const sessionId = "prune-unit-stale";
    const pruneSession = vi.fn(() => ({ pruned: [], charsRemoved: 0 }));
    const result = maybePruneToolResults(
      {
        session: { id: sessionId },
        sessionId,
        config: pruningConfig(),
        pruner: { pruneSession },
        meter: {
          measure: () => ({ totalTokens: 120000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        estimate: 120000,
        window: 200000,
        now: 1000,
      },
      makeDeps("/unused-dsh-prune-stale", { isCurrent: () => false }),
      runtime,
    );
    expect(result).toBe(null);
    expect(pruneSession).not.toHaveBeenCalled();
  });
});

describe("apply DSH active pruning service resolution", () => {
  test("prefers preset isolate toolResultPruner via agentPresets.serviceFor, then agent ctx, then root capture, and never blocks triggers when absent", async () => {
    const globalRecord = globalThis as Record<string, unknown>;
    const priorShared = globalRecord.__vccBrainDshRuntime;
    const scenarios = [
      { key: "preset", serviceForReturns: true, agentGetReturns: true, rootReturns: true },
      { key: "agent", serviceForReturns: false, agentGetReturns: true, rootReturns: true },
      { key: "root", serviceForReturns: false, agentGetReturns: false, rootReturns: true },
      { key: "none", serviceForReturns: false, agentGetReturns: false, rootReturns: false },
    ];
    try {
      for (const scenario of scenarios) {
        delete globalRecord.__vccBrainDshRuntime;
        const stateDirectory = await mkdtemp(join(tmpdir(), `dsh-apply-prune-${scenario.key}-`));
        const projectDirectory = await mkdtemp(join(tmpdir(), "dsh-apply-prune-proj-"));
        coreMocks.stateDirectory = stateDirectory;
        try {
          coreMocks.loadMemorySnapshot.mockResolvedValue({ ok: true });
          coreMocks.renderPreamble.mockReturnValue({
            loaded: true,
            initialized: true,
            content: "brain preamble",
          });

          const makePruner = () => ({
            pruneSession: vi.fn(() => ({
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
            })),
          });
          const presetPruner = makePruner();
          const agentPruner = makePruner();
          const rootPruner = makePruner();
          const meter = {
            measure: () => ({ totalTokens: 120000 }),
            contextPressure: () => ({ contextWindow: 200000 }),
          };
          const compaction = {
            compactIfNeeded: vi.fn(async () => null),
          };
          const serviceFor = vi.fn((_agent: unknown, name: string) => {
            if (name === "compaction") return compaction;
            if (name === "toolResultPruner" && scenario.serviceForReturns) return presetPruner;
            return undefined;
          });
          const agentPresets = { serviceFor };
          const handlers = new Map<string, (...args: unknown[]) => unknown>();
          const injectCallbacks = new Map<string, (scoped: Context) => void>();
          const context = {
            inject: (names: string[], callback: (scoped: Context) => void) => {
              for (const n of names) injectCallbacks.set(n, callback);
            },
            on: (event: string, handler: (...args: unknown[]) => unknown) => {
              handlers.set(event, handler);
            },
            get: (name: string) => (name === "agentPresets" ? agentPresets : undefined),
            logger: { warn: vi.fn(), info: vi.fn() },
          };

          apply(context as unknown as Context, {
            contextManagement: {
              enabled: true,
              ratio: 0.5,
              hardCapTokens: 950000,
              compactOnComplete: false,
              compactFloorTokens: 1000,
              pruneToolResults: true,
              pruneThresholdRatio: 0.4,
              pruneFloorTokens: 16000,
            },
          });

          if (scenario.rootReturns) {
            injectCallbacks.get("toolResultPruner")?.({
              toolResultPruner: rootPruner,
            } as unknown as Context);
          }
          injectCallbacks.get("tokenMeter")?.({
            tokenMeter: meter,
          } as unknown as Context);

          const runtime = globalRecord.__vccBrainDshRuntime as DshRuntime;
          expect(runtime).toBeDefined();
          const sessionId = `apply-prune-${scenario.key}`;
          const session = { id: sessionId };
          const agent = {
            session: { id: sessionId, header: { cwd: projectDirectory } },
            ctx: {
              get: (name: string) => {
                if (name === "tokenMeter") return meter;
                if (name === "toolResultPruner" && scenario.agentGetReturns) return agentPruner;
                return undefined;
              },
            },
          };

          const assemble = handlers.get("system-prompt/assemble");
          await assemble?.({ sections: [] }, { agent }, async () => ({ sections: [] }));
          handlers.get("agent/created")?.({ agent });
          const preStep = handlers.get("agent/pre-step");
          await preStep?.(
            { agent, signal: new AbortController().signal },
            async () => ({ kind: "continue" }) as never,
          );

          handlers.get("session/event")?.(session, {
            type: "turn/end",
            data: { turn: 1, reason: { kind: "completed" } },
          });
          await sessionRuntime(runtime, sessionId).triggerStashInFlight;

          if (scenario.serviceForReturns) {
            expect(presetPruner.pruneSession).toHaveBeenCalledTimes(1);
            expect(agentPruner.pruneSession).not.toHaveBeenCalled();
            expect(rootPruner.pruneSession).not.toHaveBeenCalled();
          } else if (scenario.agentGetReturns) {
            expect(presetPruner.pruneSession).not.toHaveBeenCalled();
            expect(agentPruner.pruneSession).toHaveBeenCalledTimes(1);
            expect(rootPruner.pruneSession).not.toHaveBeenCalled();
          } else if (scenario.rootReturns) {
            expect(agentPruner.pruneSession).not.toHaveBeenCalled();
            expect(rootPruner.pruneSession).toHaveBeenCalledTimes(1);
          } else {
            expect(sessionRuntime(runtime, sessionId).pendingCompaction?.cause).toBe("ratio");
          }
        } finally {
          await rm(stateDirectory, { recursive: true, force: true });
          await rm(projectDirectory, { recursive: true, force: true });
        }
      }
    } finally {
      coreMocks.loadMemorySnapshot.mockReset();
      coreMocks.renderPreamble.mockReset();
      if (priorShared === undefined) {
        delete globalRecord.__vccBrainDshRuntime;
      } else {
        globalRecord.__vccBrainDshRuntime = priorShared;
      }
    }
  });
});

test("sessionRuntime backfills prune fields on pre-existing shared-runtime session objects", () => {
  const runtime = createDshRuntime();
  const fresh = sessionRuntime(runtime, "legacy-seed");
  const legacy: Record<string, unknown> = { ...fresh };
  delete legacy.pruneInFlight;
  delete legacy.lastPruneTokens;
  delete legacy.lastPruneFailure;
  runtime.sessions.set("legacy-backfill", legacy as unknown as ReturnType<typeof sessionRuntime>);

  const restored = sessionRuntime(runtime, "legacy-backfill");
  expect(restored).toBe(legacy);
  expect(restored.pruneInFlight).toBe(false);
  expect(restored.lastPruneTokens).toBe(null);
  expect(restored.lastPruneFailure).toBe(null);
});
