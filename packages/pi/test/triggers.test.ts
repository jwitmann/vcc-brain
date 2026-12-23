import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { piStateRoots } from "../src/context-handler.ts";
import {
  clearPiCompactionFailure,
  createPiSessionRuntime,
  ensurePiSessionHydrated,
  type PiSessionRuntime,
  piShouldSuppressCompactionRequest,
  recordPiCompactionFailure,
  resetPiSessionRuntime,
  setPiBrainAvailable,
} from "../src/session-runtime.ts";
import {
  buildPiTriggerInstructions,
  registerPiTriggers,
  runPiIdleCompactionDispatch,
} from "../src/triggers.ts";

type Handler = (event: never, context: ExtensionContext) => Promise<unknown>;

const SESSION = "trig-session";
let dir = "";
let home = "";
let runtime: PiSessionRuntime;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-trig-dir-"));
  home = await mkdtemp(join(tmpdir(), "pi-trig-home-"));
  runtime = createPiSessionRuntime();
  runtime.piTuckPresent = false;
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function enable(overrides: Record<string, unknown> = {}): Promise<void> {
  await mkdir(join(home, ".vcc-brain"), { recursive: true });
  await writeFile(
    join(home, ".vcc-brain", "config.json"),
    JSON.stringify({
      contextManagement: {
        enabled: true,
        ratio: 0.5,
        hardCapTokens: 500_000,
        compactOnComplete: true,
        compactFloorTokens: 32_000,
        ...overrides,
      },
    }),
    "utf8",
  );
}

function triggerContext(tokens: number | null, idleState = true, window = 100_000) {
  let idle = idleState;
  return {
    cwd: home,
    getContextUsage: () => ({ tokens, contextWindow: window, percent: 50 }),
    compact: vi.fn(),
    isIdle: () => idle,
    setIdle: (value: boolean) => {
      idle = value;
    },
    hasUI: false,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => SESSION, getSessionDir: () => dir },
  };
}

function installPi() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    getAllTools: () => [],
    getCommands: () => [],
  } as unknown as ExtensionAPI;
  registerPiTriggers(pi, runtime);
  return handlers;
}

async function runSettledCycle(
  tokens: number,
  idleState = true,
): Promise<ReturnType<typeof triggerContext>> {
  const handlers = installPi();
  const context = triggerContext(tokens, idleState);
  await handlers.get("agent_end")?.(undefined as never, context as unknown as ExtensionContext);
  await handlers.get("agent_settled")?.(
    { type: "agent_settled", aborted: false } as never,
    context as unknown as ExtensionContext,
  );
  vi.runAllTimers();
  return context;
}

type DispatchArgs = Parameters<typeof runPiIdleCompactionDispatch>[2];

function dispatchArgs(overrides: Partial<DispatchArgs> = {}): DispatchArgs {
  return {
    generation: runtime.epoch,
    sessionID: SESSION,
    firedKind: "ratio",
    nextState: { fired: { ratio: 60_000 } },
    estimate: 60_000,
    piTuck: false,
    runEndedAt: 0,
    now: Date.now(),
    ...overrides,
  };
}

describe("buildPiTriggerInstructions", () => {
  test("references Brain paths and read_omitted recovery rule", () => {
    const text = buildPiTriggerInstructions();
    expect(text).toContain("vcc-brain-read_omitted");
    expect(text).toContain("~/.vcc-brain");
  });
});

describe("registerPiTriggers safe idle registration", () => {
  test("registers only agent_end and agent_settled (never turn_end or agent_before_settle)", () => {
    const handlers = installPi();
    expect([...handlers.keys()].sort()).toEqual(["agent_end", "agent_settled"]);
  });

  test("agent_end never calls compact and records runEndedAt", async () => {
    await enable();
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const handlers = installPi();
    const context = triggerContext(90_000);
    if (handlers.get("turn_end")) {
      await handlers.get("turn_end")?.(undefined as never, context as unknown as ExtensionContext);
    }
    await handlers.get("agent_end")?.(undefined as never, context as unknown as ExtensionContext);
    vi.runAllTimers();
    expect(context.compact).not.toHaveBeenCalled();
    expect(typeof runtime.runEndedAtBySession.get(SESSION)).toBe("number");
  });

  test("agent_settled in backstop dispatches pressure over ratio with shaping instructions", async () => {
    await enable({ compactOnComplete: false });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const context = await runSettledCycle(60_000);

    expect(context.compact).toHaveBeenCalledTimes(1);
    const options = context.compact.mock.calls[0]?.[0] as
      | { customInstructions?: string }
      | undefined;
    expect(typeof options?.customInstructions).toBe("string");
    expect(options?.customInstructions ?? "").toContain("vcc-brain-read_omitted");

    const pending = runtime.pendingCompactionRequests.get(SESSION);
    expect(pending?.cause).toBe("ratio");
    expect(pending?.estimate).toBe(60_000);
    expect(pending?.shapedInstructions).toBe(true);
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBe(60_000);
  });

  test("agent_settled in backstop fires task-complete over floor when pressure below ratio", async () => {
    await enable({ ratio: 0.9, compactFloorTokens: 32_000 });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const context = await runSettledCycle(45_000);

    expect(context.compact).toHaveBeenCalledTimes(1);
    expect(runtime.pendingCompactionRequests.get(SESSION)?.cause).toBe("task-complete");
    expect(runtime.triggerState.get(SESSION)?.fired["task-complete"]).toBe(45_000);
  });

  test("agent_settled under pi-tuck stands down pressure and keeps task-complete with undefined instructions", async () => {
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);

    // Pressure-only over ratio must not dispatch under pi-tuck.
    await enable({ ratio: 0.5, compactOnComplete: false });
    runtime.piTuckPresent = true;
    const pressureOnlyContext = triggerContext(60_000);
    const pressureOnlyHandlers = installPi();
    await pressureOnlyHandlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false } as never,
      pressureOnlyContext as unknown as ExtensionContext,
    );
    vi.runAllTimers();
    expect(pressureOnlyContext.compact).not.toHaveBeenCalled();

    // task-complete over floor still fires with customInstructions undefined.
    await enable({ ratio: 0.5, compactOnComplete: true, compactFloorTokens: 32_000 });
    runtime.piTuckPresent = true;
    const context = await runSettledCycle(55_000);
    expect(context.compact).toHaveBeenCalledTimes(1);
    const options = context.compact.mock.calls[0]?.[0] as
      | { customInstructions?: unknown }
      | undefined;
    expect(options?.customInstructions).toBeUndefined();
    expect(runtime.pendingCompactionRequests.get(SESSION)?.cause).toBe("task-complete");
    expect(runtime.pendingCompactionRequests.get(SESSION)?.shapedInstructions).toBe(false);
    expect(runtime.triggerState.get(SESSION)?.fired["task-complete"]).toBe(55_000);
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBeUndefined();
  });

  test("aborted or non-idle agent_settled never dispatches", async () => {
    await enable({ compactOnComplete: false });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const handlers = installPi();

    const aborted = triggerContext(90_000);
    await handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: true } as never,
      aborted as unknown as ExtensionContext,
    );
    vi.runAllTimers();
    expect(aborted.compact).not.toHaveBeenCalled();

    const nonIdle = triggerContext(90_000, false);
    await handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false } as never,
      nonIdle as unknown as ExtensionContext,
    );
    vi.runAllTimers();
    expect(nonIdle.compact).not.toHaveBeenCalled();
  });

  test("non-idle at dispatch time leaves trigger unstamped so a later idle settle can fire", async () => {
    await enable({ compactOnComplete: false });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const handlers = installPi();

    const context = triggerContext(60_000, true);
    await handlers.get("agent_end")?.(undefined as never, context as unknown as ExtensionContext);
    await handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false } as never,
      context as unknown as ExtensionContext,
    );
    // New run already started before timer fired.
    context.setIdle(false);
    vi.runAllTimers();
    expect(context.compact).not.toHaveBeenCalled();
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBeUndefined();
    expect(runtime.pendingCompactionRequests.has(SESSION)).toBe(false);

    context.setIdle(true);
    await handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false } as never,
      context as unknown as ExtensionContext,
    );
    vi.runAllTimers();
    expect(context.compact).toHaveBeenCalledTimes(1);
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBe(60_000);
  });

  test("duplicate-cut guard skips when a compaction completed at or after runEndedAt", async () => {
    await enable({ compactOnComplete: false });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);
    const handlers = installPi();
    const context = triggerContext(60_000);
    await handlers.get("agent_end")?.(undefined as never, context as unknown as ExtensionContext);
    const runEndedAt = runtime.runEndedAtBySession.get(SESSION) ?? 0;
    runtime.lastCompactionAtBySession.set(SESSION, runEndedAt);

    await handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false } as never,
      context as unknown as ExtensionContext,
    );
    vi.runAllTimers();
    expect(context.compact).not.toHaveBeenCalled();
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBeUndefined();
  });
});

describe("runPiIdleCompactionDispatch direct guards", () => {
  test("stale generation, non-idle context, and unavailable Brain never dispatch", () => {
    setPiBrainAvailable(runtime, SESSION, true);
    const context = triggerContext(60_000, true);
    expect(
      runPiIdleCompactionDispatch(
        context as unknown as ExtensionContext,
        runtime,
        dispatchArgs({ generation: runtime.epoch + 1 }),
      ),
    ).toBe(false);

    const nonIdle = triggerContext(60_000, false);
    expect(
      runPiIdleCompactionDispatch(nonIdle as unknown as ExtensionContext, runtime, dispatchArgs()),
    ).toBe(false);

    setPiBrainAvailable(runtime, SESSION, false);
    expect(
      runPiIdleCompactionDispatch(context as unknown as ExtensionContext, runtime, dispatchArgs()),
    ).toBe(false);
    expect(context.compact).not.toHaveBeenCalled();
    expect(nonIdle.compact).not.toHaveBeenCalled();
  });

  test("duplicate runEndedAt guard and isPiBrainAvailable check block", () => {
    setPiBrainAvailable(runtime, SESSION, true);
    const context = triggerContext(60_000, true);
    runtime.lastCompactionAtBySession.set(SESSION, 2_000);
    expect(
      runPiIdleCompactionDispatch(
        context as unknown as ExtensionContext,
        runtime,
        dispatchArgs({ runEndedAt: 1_000 }),
      ),
    ).toBe(false);
    expect(context.compact).not.toHaveBeenCalled();
  });

  test("successful dispatch commits nextState and pending entry; sync throw leaves both clean", () => {
    setPiBrainAvailable(runtime, SESSION, true);
    const context = triggerContext(60_000, true);
    const ok = runPiIdleCompactionDispatch(
      context as unknown as ExtensionContext,
      runtime,
      dispatchArgs({ now: 12_345 }),
    );
    expect(ok).toBe(true);
    expect(context.compact).toHaveBeenCalledTimes(1);
    expect(runtime.triggerState.get(SESSION)).toEqual({ fired: { ratio: 60_000 } });
    expect(runtime.pendingCompactionRequests.get(SESSION)).toEqual({
      cause: "ratio",
      estimate: 60_000,
      shapedInstructions: true,
      at: 12_345,
    });

    const throwingRuntime = createPiSessionRuntime();
    setPiBrainAvailable(throwingRuntime, SESSION, true);
    const throwing = triggerContext(60_000, true);
    throwing.compact.mockImplementation(() => {
      throw new Error("sync dispatch failure");
    });
    expect(
      runPiIdleCompactionDispatch(
        throwing as unknown as ExtensionContext,
        throwingRuntime,
        dispatchArgs(),
      ),
    ).toBe(false);
    expect(throwingRuntime.triggerState.has(SESSION)).toBe(false);
    expect(throwingRuntime.pendingCompactionRequests.has(SESSION)).toBe(false);
  });

  test("onError before session_compact_failed clears matching pending and restores prior triggerState", () => {
    setPiBrainAvailable(runtime, SESSION, true);
    runtime.triggerState.set(SESSION, { fired: { "task-complete": 20_000 } });
    const context = triggerContext(60_000, true);
    const ok = runPiIdleCompactionDispatch(
      context as unknown as ExtensionContext,
      runtime,
      dispatchArgs({ now: 50_000 }),
    );
    expect(ok).toBe(true);
    const options = context.compact.mock.calls[0]?.[0] as
      | { onError?: (error: Error) => void }
      | undefined;
    expect(typeof options?.onError).toBe("function");
    expect(runtime.pendingCompactionRequests.has(SESSION)).toBe(true);

    options?.onError?.(new Error("abort failed before compact try block"));

    expect(runtime.pendingCompactionRequests.has(SESSION)).toBe(false);
    expect(runtime.triggerState.get(SESSION)).toEqual({ fired: { "task-complete": 20_000 } });
    expect(runtime.lastCompactionFailure.has(SESSION)).toBe(false);
    expect(piShouldSuppressCompactionRequest(runtime, SESSION, 60_000, 100_000, Date.now())).toBe(
      false,
    );
  });

  test("onError before session_compact_failed deletes triggerState when none existed before dispatch", () => {
    setPiBrainAvailable(runtime, SESSION, true);
    const context = triggerContext(60_000, true);
    expect(
      runPiIdleCompactionDispatch(
        context as unknown as ExtensionContext,
        runtime,
        dispatchArgs({ now: 50_000 }),
      ),
    ).toBe(true);
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBe(60_000);
    const options = context.compact.mock.calls[0]?.[0] as
      | { onError?: (error: Error) => void }
      | undefined;

    options?.onError?.(new Error("abort failed before compact try block"));

    expect(runtime.pendingCompactionRequests.has(SESSION)).toBe(false);
    expect(runtime.triggerState.has(SESSION)).toBe(false);
  });

  test("onError after session_compact_failed consumed pending leaves failure backoff untouched", async () => {
    setPiBrainAvailable(runtime, SESSION, true);
    const context = triggerContext(60_000, true);
    expect(
      runPiIdleCompactionDispatch(
        context as unknown as ExtensionContext,
        runtime,
        dispatchArgs({ now: 50_000 }),
      ),
    ).toBe(true);
    const options = context.compact.mock.calls[0]?.[0] as
      | { onError?: (error: Error) => void }
      | undefined;

    // Pi emits session_compact_failed inside compact()'s catch before rejecting.
    runtime.pendingCompactionRequests.delete(SESSION);
    await recordPiCompactionFailure(runtime, piStateRoots(dir).base, SESSION, 60_000);
    options?.onError?.(new Error("Compaction failed: provider timeout"));

    expect(runtime.lastCompactionFailure.has(SESSION)).toBe(true);
    expect(piShouldSuppressCompactionRequest(runtime, SESSION, 60_000, 100_000, Date.now())).toBe(
      true,
    );
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBe(60_000);
  });
});

describe("trigger hydration and failure backoff", () => {
  test("hydrated trim receipts seed dedup on fresh runtime", async () => {
    await enable({ compactOnComplete: false });
    const { receiptRoot, base } = piStateRoots(dir);
    await appendReceipt(receiptRoot, SESSION, {
      kind: "trim",
      trigger: "ratio",
      at: new Date().toISOString(),
      tokens: 95_000,
      removed: 1_000,
      omissions: 1,
    });
    const fresh = createPiSessionRuntime();
    setPiBrainAvailable(fresh, SESSION, true);
    await ensurePiSessionHydrated(fresh, receiptRoot, base, SESSION);
    expect(fresh.triggerState.get(SESSION)?.fired.ratio).toBe(95_000);
  });

  test("ignores cache-step receipts during hydration while reading them from disk", async () => {
    await enable({ compactOnComplete: false });
    const { receiptRoot, base } = piStateRoots(dir);
    await appendReceipt(receiptRoot, SESSION, {
      kind: "cache-step",
      harness: "pi",
      source: "live",
      sessionId: SESSION,
      seq: null,
      at: "2026-12-23T15:00:00.000Z",
      endedAtMs: 1_796_000_000_000,
      modelKey: "p/m",
      input: 100,
      cacheRead: 500,
      cacheWrite: null,
      costUsd: 0.01,
      sameModel: true,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 500,
      prefixTotalTokensEst: 600,
      msSincePrevStep: 2000,
      cacheTtlMs: null,
    });
    await appendReceipt(receiptRoot, SESSION, {
      kind: "trim",
      trigger: "ratio",
      at: new Date().toISOString(),
      tokens: 95_000,
      removed: 1_000,
      omissions: 1,
    });

    const read = await readReceipts(receiptRoot, SESSION);
    expect(read.ok && read.value.filter(receipt => receipt.kind === "cache-step")).toHaveLength(1);

    const fresh = createPiSessionRuntime();
    setPiBrainAvailable(fresh, SESSION, true);
    await ensurePiSessionHydrated(fresh, receiptRoot, base, SESSION);
    expect(fresh.triggerState.get(SESSION)?.fired).toEqual({ ratio: 95_000 });
    expect(fresh.refusals.has(SESSION)).toBe(false);
    expect(fresh.lastCompactionFailure.get(SESSION)).toBeUndefined();
  });

  test("suppression and failure backoff do not stamp fired markers via agent_settled", async () => {
    await enable({ compactOnComplete: false });
    vi.useFakeTimers();
    setPiBrainAvailable(runtime, SESSION, true);

    await recordPiCompactionFailure(runtime, piStateRoots(dir).base, SESSION, 60_000);
    const suppressed = await runSettledCycle(60_000);
    expect(suppressed.compact).not.toHaveBeenCalled();
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBeUndefined();

    await clearPiCompactionFailure(runtime, piStateRoots(dir).base, SESSION);
    const cleared = await runSettledCycle(65_000);
    expect(cleared.compact).toHaveBeenCalledTimes(1);
    expect(runtime.triggerState.get(SESSION)?.fired.ratio).toBe(65_000);
  });

  test("shutdown reset releases trigger maps so a reused session id never inherits stale state", () => {
    runtime.triggerState.set(SESSION, { fired: { ratio: 50_000 } });
    runtime.runEndedAtBySession.set(SESSION, 100);
    resetPiSessionRuntime(runtime, SESSION);
    expect(runtime.triggerState.has(SESSION)).toBe(false);
    expect(runtime.runEndedAtBySession.has(SESSION)).toBe(false);
  });
});
