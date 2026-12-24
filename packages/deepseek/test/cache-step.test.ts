import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { cacheMessageFromParts, canonicalJson } from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  type CacheStepReceipt,
  isCacheStepReceipt,
  readReceipts,
} from "@jwitmann/vcc-brain-core/context/receipts";
import { failure } from "@jwitmann/vcc-brain-core/utils";
import { afterEach, describe, expect, test, vi } from "vitest";

const coreMocks = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
  stateDirectory: "",
}));

const receiptControl = vi.hoisted(() => ({
  holdNextCacheStep: false,
  entered: null as (() => void) | null,
  release: null as (() => void) | null,
  failCacheSteps: false,
  pendingWrites: new Set<Promise<unknown>>(),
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
vi.mock("@jwitmann/vcc-brain-core/context/receipts", async importOriginal => {
  const actual = await importOriginal<typeof import("@jwitmann/vcc-brain-core/context/receipts")>();
  return {
    ...actual,
    appendReceipt: async (
      root: string,
      sessionId: string,
      receipt: Parameters<typeof actual.appendReceipt>[2],
    ) => {
      const tracked = (async () => {
        if (receipt.kind === "cache-step") {
          if (receiptControl.failCacheSteps) {
            return failure({ path: join(root, `${sessionId}.log`), cause: new Error("disk full") });
          }
          if (receiptControl.holdNextCacheStep) {
            receiptControl.holdNextCacheStep = false;
            const gate = Promise.withResolvers<void>();
            receiptControl.release = () => gate.resolve();
            receiptControl.entered?.();
            await gate.promise;
          }
        }
        return actual.appendReceipt(root, sessionId, receipt);
      })();
      receiptControl.pendingWrites.add(tracked);
      const untrack = () => receiptControl.pendingWrites.delete(tracked);
      void tracked.then(untrack, untrack);
      return tracked;
    },
  };
});

import {
  createDshCacheStepEmitter,
  type DshCacheStepDeps,
  registerDshCacheStepStream,
} from "../src/cache-step.ts";
import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { dispatchSessionEvent } from "../src/events.ts";
import { apply } from "../src/index.ts";
import {
  createDshRuntime,
  ensureSessionHydrated,
  sessionRuntime,
  sharedDshRuntime,
} from "../src/runtime.ts";

const SHARED_RUNTIME_KEY = "__vccBrainDshRuntime";
const T0 = 1_700_000_000_000;

type Handler = (...args: unknown[]) => unknown;

type HostHarness = {
  readonly stateDirectory: string;
  readonly projectDirectory: string;
  readonly context: Context;
  readonly loggerWarn: ReturnType<typeof vi.fn>;
  readonly assemble: (sessionId: string) => Promise<void>;
  readonly stream: (options: Record<string, unknown>) => Promise<readonly StreamChunk[]>;
  readonly emitSessionEvent: (
    sessionId: string,
    rawEvent: Record<string, unknown>,
  ) => Promise<void>;
};

const tempDirectories: string[] = [];

afterEach(async () => {
  receiptControl.release?.();
  receiptControl.release = null;
  await flushReceiptWrites();
  delete (globalThis as Record<string, unknown>)[SHARED_RUNTIME_KEY];
  coreMocks.loadMemorySnapshot.mockReset();
  coreMocks.renderPreamble.mockReset();
  receiptControl.holdNextCacheStep = false;
  receiptControl.entered = null;
  receiptControl.release = null;
  receiptControl.failCacheSteps = false;
  await Promise.all(
    tempDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  );
});

function deepFreeze(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirectories.push(dir);
  return dir;
}

function configureBrain(brainAvailable: boolean): void {
  coreMocks.loadMemorySnapshot.mockResolvedValue({ ok: true });
  coreMocks.renderPreamble.mockReturnValue({
    loaded: brainAvailable,
    initialized: brainAvailable,
    content: brainAvailable ? "brain preamble" : "",
  });
}

type PluginSetup = {
  readonly contextManagementEnabled: boolean | null;
  readonly preambleRefreshEnabled: boolean | null;
  readonly projectConfig: Record<string, unknown> | null;
  readonly brainAvailable: boolean;
};

async function setupPlugin(setup: PluginSetup): Promise<HostHarness> {
  configureBrain(setup.brainAvailable);
  const stateDirectory = await makeTempDir("dsh-cache-step-state-");
  coreMocks.stateDirectory = stateDirectory;
  const projectDirectory = await makeTempDir("dsh-cache-step-proj-");
  if (setup.projectConfig !== null) {
    const configDirectory = join(projectDirectory, ".vcc-brain");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(
      join(configDirectory, "config.json"),
      JSON.stringify(setup.projectConfig),
      "utf8",
    );
  }

  const listeners = new Map<string, Handler[]>();
  const loggerWarn = vi.fn();
  const context = {
    inject: () => undefined,
    on: (event: string, handler: Handler) => {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    get: () => undefined,
    logger: { warn: loggerWarn, info: vi.fn() },
  } as unknown as Context;

  const pluginConfig: Record<string, unknown> = {};
  if (setup.contextManagementEnabled !== null) {
    pluginConfig.contextManagement = {
      ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
      enabled: setup.contextManagementEnabled,
      compactOnComplete: false,
    };
  }
  if (setup.preambleRefreshEnabled !== null) {
    pluginConfig.preambleRefresh = { enabled: setup.preambleRefreshEnabled };
  }
  apply(context, pluginConfig);

  return {
    stateDirectory,
    projectDirectory,
    context,
    loggerWarn,
    assemble: async (sessionId: string) => {
      const agent = { session: { id: sessionId, header: { cwd: projectDirectory } } };
      const assembly = { sections: [] as unknown[] };
      const stack = [...(listeners.get("system-prompt/assemble") ?? [])];
      const run = async (index: number, current: unknown): Promise<unknown> => {
        const handler = stack[index];
        if (handler === undefined) return current;
        return handler(current, { agent }, () => run(index + 1, current));
      };
      await run(0, assembly);
    },
    stream: async (options: Record<string, unknown>) => {
      const stack = [...(listeners.get("llm/stream") ?? [])];
      const run = (index: number): AsyncIterable<StreamChunk> => {
        const handler = stack[index];
        if (handler === undefined) {
          return (async function* terminal(): AsyncGenerator<StreamChunk> {
            yield { type: "finish", reason: { kind: "completed" } } as unknown as StreamChunk;
          })();
        }
        return handler(options, () => run(index + 1)) as AsyncIterable<StreamChunk>;
      };
      const iterable = run(0);
      const chunks: StreamChunk[] = [];
      for await (const chunk of iterable) {
        chunks.push(chunk);
      }
      return chunks;
    },
    emitSessionEvent: async (sessionId: string, rawEvent: Record<string, unknown>) => {
      const session = { id: sessionId };
      const results = (listeners.get("session/event") ?? []).map(handler => {
        try {
          return Promise.resolve(handler(session, rawEvent)).catch(() => undefined);
        } catch {
          return Promise.resolve(undefined);
        }
      });
      await Promise.all(results);
      const tracked = sessionRuntime(sharedDshRuntime(), sessionId).triggerStashInFlight;
      if (tracked !== null) await tracked;
    },
  };
}

type LoopSpec = {
  readonly sessionId: string;
  readonly messages: readonly unknown[];
  readonly tools: readonly unknown[] | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly system: string | null;
  readonly purpose: string | null;
  readonly marked: boolean;
};

function textMessage(role: string, text: string): Record<string, unknown> {
  return { role, content: [{ type: "text", text }] };
}

function loopRequest(spec: LoopSpec): Record<string, unknown> {
  const request: Record<string, unknown> = {
    provider: spec.provider ?? "deepseek",
    model: spec.model ?? "deepseek-chat",
    messages: spec.messages,
    sessionId: spec.sessionId,
    signal: new AbortController().signal,
  };
  if (spec.tools !== null) request.tools = spec.tools;
  if (spec.system !== null) request.system = spec.system;
  if (spec.purpose !== null) request.purpose = spec.purpose;
  deepFreeze(request);
  if (!spec.marked) return request;
  const marked = markAgentLoopRequest(request as unknown as GenerateOptions);
  return marked as unknown as Record<string, unknown>;
}

type StepSpec = {
  readonly seq: number | null;
  readonly time: number | null;
  readonly turn: number | null;
  readonly step: number | null;
  readonly inputTokens: unknown;
  readonly cacheReadTokens: unknown;
  readonly cacheWriteTokens: unknown;
  readonly provider: string | null;
  readonly model: string | null;
  readonly omitSource: boolean;
};

function assistantEvent(sessionText: string, spec: StepSpec): Record<string, unknown> {
  const usage: Record<string, unknown> = {};
  if (spec.inputTokens !== undefined) usage.inputTokens = spec.inputTokens;
  if (spec.cacheReadTokens !== undefined) usage.cacheReadTokens = spec.cacheReadTokens;
  if (spec.cacheWriteTokens !== undefined) usage.cacheWriteTokens = spec.cacheWriteTokens;
  const data: Record<string, unknown> = {
    message: {
      role: "assistant",
      ...(spec.omitSource
        ? {}
        : {
            source: {
              kind: "model",
              provider: spec.provider ?? "deepseek",
              model: spec.model ?? "deepseek-chat",
            },
          }),
      content: [{ type: "text", text: sessionText }],
    },
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
  if (spec.turn !== null) data.turn = spec.turn;
  if (spec.step !== null) data.step = spec.step;
  const event: Record<string, unknown> = { type: "assistant/message", data };
  if (spec.seq !== null) event.seq = spec.seq;
  if (spec.time !== null) event.time = spec.time;
  return event;
}

function defaultStep(seq: number, time: number): StepSpec {
  return {
    seq,
    time,
    turn: 1,
    step: seq,
    inputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: undefined,
    provider: "deepseek",
    model: "deepseek-chat",
    omitSource: false,
  };
}

async function readCacheStepReceipts(
  host: HostHarness,
  sessionId: string,
): Promise<readonly CacheStepReceipt[]> {
  const all = await readAllReceipts(host, sessionId);
  return all.filter((entry): entry is CacheStepReceipt => entry.kind === "cache-step");
}

async function readAllReceipts(host: HostHarness, sessionId: string) {
  await flushReceiptWrites();
  const read = await readReceipts(join(host.stateDirectory, "context-log"), sessionId);
  if (!read.ok) throw new Error("readReceipts failed");
  return read.value;
}

const TOOLS_A = [
  { name: "bash", description: "Run shell", parameters: { type: "object" } },
  { name: "read", description: "Read file", parameters: { type: "object" } },
];

describe("DSH live cache-step telemetry", () => {
  test("round-trips a 19-key live receipt from outbound llm/stream baseline paired once with assistant/message", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-roundtrip";
    await host.assemble(sessionId);

    const messages = [textMessage("system", "system prompt"), textMessage("user", "hello cache")];
    const options = loopRequest({
      sessionId,
      messages,
      tools: TOOLS_A,
      provider: null,
      model: null,
      system: null,
      purpose: null,
      marked: true,
    });
    const snapshotBefore = JSON.stringify(options);
    const chunks = await host.stream(options);
    expect(chunks).toHaveLength(1);
    expect(JSON.stringify(options)).toBe(snapshotBefore);

    await host.emitSessionEvent(
      sessionId,
      assistantEvent("assistant reply", {
        ...defaultStep(7, T0 + 1000),
        inputTokens: 42,
        cacheReadTokens: 128,
        cacheWriteTokens: 16,
      }),
    );

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0];
    expect(receipt && Object.keys(receipt)).toHaveLength(19);
    expect(receipt).toMatchObject({
      kind: "cache-step",
      harness: "dsh",
      source: "live",
      sessionId,
      seq: 7,
      endedAtMs: T0 + 1000,
      at: new Date(T0 + 1000).toISOString(),
      modelKey: "deepseek/deepseek-chat",
      input: 42,
      cacheRead: 128,
      cacheWrite: 16,
      costUsd: null,
      cacheTtlMs: null,
      sameModel: false,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
      msSincePrevStep: null,
    });
    expect(receipt?.prefixTotalTokensEst).toBeGreaterThan(0);

    expect(receipt?.prefixTotalTokensEst).toBe(sumExpectedTokens(messages));
    expect(isCacheStepReceipt(receipt)).toBe(true);
    expect(isCacheStepReceipt({ ...receipt, cacheRead: -1 })).toBe(false);
    expect(
      isCacheStepReceipt(
        Object.fromEntries(Object.entries(receipt ?? {}).filter(([key]) => key !== "input")),
      ),
    ).toBe(false);

    // Privacy: no conversation text or `cwd` ever enters the receipt log.
    const raw = JSON.stringify(receipts);
    expect(raw).not.toContain("system prompt");
    expect(raw).not.toContain("hello cache");
    expect(raw).not.toContain("assistant reply");
    expect(raw).not.toContain(host.projectDirectory);

    // Never a substitute for trim/compact receipts.
    const all = await readAllReceipts(host, sessionId);
    expect(all).toHaveLength(1);
    expect(all[0]?.kind).toBe("cache-step");
  });

  test("computes common prefix through a middle cut and tracks model, system, tools, and time deltas across steps", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-prefix";
    await host.assemble(sessionId);

    const systemMessage = textMessage("system", "stable system instructions");
    const userOne = textMessage("user", "first user question");
    const assistantOne = textMessage("assistant", "first assistant answer");
    const userTwo = textMessage("user", "second user question");
    const cutSummary = textMessage("user", "compacted middle replacement");

    // Step 1 outbound baseline (before step 1's own response).
    const step1Messages = [systemMessage, userOne];
    await host.stream(
      loopRequest({
        sessionId,
        messages: step1Messages,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("a1", defaultStep(1, T0)));

    // Step 2 tail growth: common prefix is all three prior messages.
    const step2Messages = [systemMessage, userOne, assistantOne, userTwo];
    await host.stream(
      loopRequest({
        sessionId,
        messages: step2Messages,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("a2", { ...defaultStep(2, T0 + 2500), inputTokens: 10 }),
    );

    // Step 3 middle cut at position 2: positions 0 and 1 still match.
    const step3Messages = [systemMessage, userOne, cutSummary, userTwo];
    await host.stream(
      loopRequest({
        sessionId,
        messages: step3Messages,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("a3", defaultStep(3, T0 + 4000)));

    // Step 4 system prompt changes.
    const systemV2 = textMessage("system", "changed system instructions");
    const step4Messages = [systemV2, userOne, cutSummary, userTwo];
    await host.stream(
      loopRequest({
        sessionId,
        messages: step4Messages,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("a4", defaultStep(4, T0 + 5000)));

    // Step 5 tool list changes.
    const toolsV2 = [
      ...TOOLS_A,
      { name: "edit", description: "Edit", parameters: { type: "object" } },
    ];
    await host.stream(
      loopRequest({
        sessionId,
        messages: step4Messages,
        tools: toolsV2,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("a5", defaultStep(5, T0 + 6000)));

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(5);
    // Previous baseline is step 1's outbound (before step 1's own response),
    // so positional common prefix ends after `userOne` (index 1).
    const expectedCommonStep2 = sumExpectedTokens([systemMessage, userOne]);
    const expectedCommonCut = sumExpectedTokens([systemMessage, userOne]);

    expect(receipts[1]).toMatchObject({
      sameModel: true,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: expectedCommonStep2,
      prefixTotalTokensEst: sumExpectedTokens(step2Messages),
      msSincePrevStep: 2500,
    });
    expect(receipts[2]).toMatchObject({
      sameModel: true,
      systemChanged: false,
      prefixCommonTokensEst: expectedCommonCut,
      prefixTotalTokensEst: sumExpectedTokens(step3Messages),
      msSincePrevStep: 1500,
    });
    expect(expectedCommonCut).toBeGreaterThan(0);
    expect(expectedCommonCut).toBeLessThan(sumExpectedTokens(step3Messages));
    expect(receipts[3]).toMatchObject({
      systemChanged: true,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
    });
    expect(receipts[4]).toMatchObject({
      systemChanged: false,
      toolsChanged: true,
    });
  });

  test("preserves reported 0 vs unreported null cache counters and maps costUsd/cacheTtlMs to null", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-nulls";
    await host.assemble(sessionId);
    const base = loopRequest({
      sessionId,
      messages: [textMessage("user", "counters")],
      tools: null,
      provider: "opencode-go",
      model: "kimi-k2",
      system: null,
      purpose: null,
      marked: true,
    });

    await host.stream(base);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("r1", {
        ...defaultStep(1, T0),
        inputTokens: 12,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        provider: "opencode-go",
        model: "kimi-k2",
      }),
    );

    await host.stream(base);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("r2", {
        ...defaultStep(2, T0 + 100),
        inputTokens: 0,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        provider: "opencode-go",
        model: "kimi-k2",
      }),
    );

    await host.stream(base);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("r3", {
        ...defaultStep(3, T0 + 200),
        inputTokens: 5,
        cacheReadTokens: Number.NaN,
        cacheWriteTokens: -3,
        provider: "opencode-go",
        model: "kimi-k2",
      }),
    );

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(3);
    expect(receipts[0]).toMatchObject({ cacheRead: 0, cacheWrite: 0, input: 12, costUsd: null });
    expect(receipts[1]).toMatchObject({ cacheRead: null, cacheWrite: null, input: 0 });
    expect(receipts[2]).toMatchObject({ cacheRead: null, cacheWrite: null, input: 5 });
    expect(receipts[0]?.modelKey).toBe("opencode-go/kimi-k2");
    expect(receipts[1]?.sameModel).toBe(true);
    expect(receipts.map(entry => entry.toolsChanged)).toEqual([false, false, false]);
    expect(receipts.every(entry => entry.cacheTtlMs === null && entry.costUsd === null)).toBe(true);
  });

  test("uses message.source modelKey first, outbound provider/model fallback, and null when neither pairs", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-modelkey";
    await host.assemble(sessionId);

    const request = loopRequest({
      sessionId,
      messages: [textMessage("user", "model key test")],
      tools: null,
      provider: "route-provider",
      model: "route-model",
      system: null,
      purpose: null,
      marked: true,
    });
    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("m1", {
        ...defaultStep(1, T0),
        provider: "upstream-provider",
        model: "upstream-model",
      }),
    );

    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("m2", { ...defaultStep(2, T0 + 10), omitSource: true }),
    );

    const emptyRoute = loopRequest({
      sessionId,
      messages: [textMessage("user", "model key test 2")],
      tools: null,
      provider: "",
      model: "m",
      system: null,
      purpose: null,
      marked: true,
    });
    await host.stream(emptyRoute);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("m3", { ...defaultStep(3, T0 + 20), omitSource: true }),
    );

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts.map(entry => entry.modelKey)).toEqual([
      "upstream-provider/upstream-model",
      "route-provider/route-model",
      null,
    ]);
    expect(receipts[2]?.sameModel).toBe(false);
  });

  test("skips non-step events and invalid usage/timestamps without updating previous baseline, and consumes pending on skipped responses", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-skips";
    await host.assemble(sessionId);
    const request = loopRequest({
      sessionId,
      messages: [textMessage("system", "sys"), textMessage("user", "u")],
      tools: TOOLS_A,
      provider: null,
      model: null,
      system: null,
      purpose: null,
      marked: true,
    });

    await host.stream(request);
    await host.emitSessionEvent(sessionId, {
      type: "assistant/attempt",
      seq: 1,
      time: T0,
      data: { turn: 1, step: 1 },
    });
    await host.emitSessionEvent(sessionId, {
      type: "compaction/summary",
      seq: 2,
      time: T0 + 1,
      data: { provider: "p", model: "m" },
    });
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("no turn", { ...defaultStep(3, T0), turn: null }),
    );
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(0);

    // Valid step at seq 4, t=T0+1000.
    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("ok1", { ...defaultStep(4, T0 + 1000), inputTokens: 20 }),
    );

    // Invalid usage step consumes pending (seq 5, t=T0+2000) -> no receipt.
    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("bad usage", { ...defaultStep(5, T0 + 2000), inputTokens: -4 }),
    );

    // Manual assistant/message without an intervening llm/stream must not pair.
    await host.emitSessionEvent(sessionId, assistantEvent("manual", defaultStep(6, T0 + 3000)));

    // Out-of-range timestamp skips (seq 7).
    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("bad time", { ...defaultStep(7, T0 + 4000), time: 8_640_000_000_000_001 }),
    );

    // Valid step at seq 8 measures `msSincePrevStep` from seq 4 (last valid recorded step).
    await host.stream(request);
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("ok2", { ...defaultStep(8, T0 + 5000), inputTokens: 30 }),
    );

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts.map(entry => entry.seq)).toEqual([4, 8]);
    expect(receipts[1]?.msSincePrevStep).toBe(4000);
  });

  test("emits at most one receipt per finished step under duplicate delivery and consumes pending once", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-once";
    await host.assemble(sessionId);
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "once")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );

    const event = assistantEvent("done", defaultStep(10, T0));
    await host.emitSessionEvent(sessionId, event);
    await host.emitSessionEvent(sessionId, event);
    await host.emitSessionEvent(sessionId, assistantEvent("dup later", defaultStep(11, T0 + 50)));

    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(1);
  });

  test("retry attempts emit assistant/attempt without receipts and overwrite pending with the retry outbound baseline", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-retry";
    await host.assemble(sessionId);

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "attempt 1")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, {
      type: "assistant/attempt",
      seq: 1,
      time: T0,
      data: { turn: 1, step: 1 },
    });

    // Retry rebuilds request with additional injected user context.
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "attempt 1"), textMessage("user", "retry context")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("ok", defaultStep(2, T0 + 500)));

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    const expected = sumExpectedTokens([
      textMessage("user", "attempt 1"),
      textMessage("user", "retry context"),
    ]);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(expected);
  });

  test("ignores non-loop requests and auxiliary purposes (compaction, auto-review, timeline-report)", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-noloop";
    await host.assemble(sessionId);

    for (const purpose of ["compaction", "auto-review", "timeline-report"]) {
      await host.stream(
        loopRequest({
          sessionId,
          messages: [textMessage("user", `purpose ${purpose}`)],
          tools: null,
          provider: null,
          model: null,
          system: null,
          purpose,
          marked: true,
        }),
      );
      await host.emitSessionEvent(sessionId, assistantEvent(`p ${purpose}`, defaultStep(1, T0)));
    }

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "unmarked")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: false,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("unmarked", defaultStep(2, T0 + 100)));

    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(0);
  });

  test("prepends explicit non-empty system string defensively when present without double-counting undefined system", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-system-field";
    await host.assemble(sessionId);
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "body")],
        tools: null,
        provider: null,
        model: null,
        system: "explicit system prompt",
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("ok", defaultStep(1, T0)));

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    const expected = sumExpectedTokens([
      textMessage("system", "explicit system prompt"),
      textMessage("user", "body"),
    ]);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(expected);
  });

  test("emits nothing when contextManagement.enabled is false, including refresh-only and shaping-enabled paths", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: false,
      preambleRefreshEnabled: true,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-cm-off";
    await host.assemble(sessionId);

    // Refresh-only mode can still shape compaction prompts; exercise both a
    // compaction stream and a primary loop stream while CM is off.
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "compact me")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: "compaction",
        marked: false,
      }),
    );
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "primary while CM off")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("r", defaultStep(1, T0)));
    await host.emitSessionEvent(sessionId, {
      type: "turn/end",
      seq: 2,
      time: T0 + 1,
      data: { turn: 1, reason: { kind: "completed" } },
    });

    expect(await readAllReceipts(host, sessionId)).toHaveLength(0);
  });

  test("honors per-project contextManagement.enabled override in both directions via warmed config cache", async () => {
    // Profile off -> project on.
    const projectOn = await setupPlugin({
      contextManagementEnabled: false,
      preambleRefreshEnabled: null,
      projectConfig: { contextManagement: { enabled: true } },
      brainAvailable: true,
    });
    await projectOn.assemble("proj-on");
    await projectOn.stream(
      loopRequest({
        sessionId: "proj-on",
        messages: [textMessage("user", "project enables")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await projectOn.emitSessionEvent("proj-on", assistantEvent("r", defaultStep(1, T0)));
    expect(await readCacheStepReceipts(projectOn, "proj-on")).toHaveLength(1);

    // Profile on -> project off.
    const projectOff = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: { contextManagement: { enabled: false } },
      brainAvailable: true,
    });
    await projectOff.assemble("proj-off");
    await projectOff.stream(
      loopRequest({
        sessionId: "proj-off",
        messages: [textMessage("user", "project disables")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await projectOff.emitSessionEvent("proj-off", assistantEvent("r", defaultStep(1, T0)));
    expect(await readCacheStepReceipts(projectOff, "proj-off")).toHaveLength(0);
  });

  test("emits nothing when Brain is unavailable and clears pending if Brain becomes unavailable before step finish", async () => {
    const unavailable = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: false,
    });
    await unavailable.assemble("no-brain");
    await unavailable.stream(
      loopRequest({
        sessionId: "no-brain",
        messages: [textMessage("user", "u")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await unavailable.emitSessionEvent("no-brain", assistantEvent("r", defaultStep(1, T0)));
    expect(await readAllReceipts(unavailable, "no-brain")).toHaveLength(0);

    // Available at llm/stream, unavailable by assistant/message.
    const flip = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    await flip.assemble("flip");
    await flip.stream(
      loopRequest({
        sessionId: "flip",
        messages: [textMessage("user", "u")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    configureBrain(false);
    await flip.assemble("flip");
    await flip.emitSessionEvent("flip", assistantEvent("r1", defaultStep(1, T0)));
    expect(await readCacheStepReceipts(flip, "flip")).toHaveLength(0);

    // Even after Brain becomes available again, the cleared pending cannot pair late.
    configureBrain(true);
    await flip.assemble("flip");
    await flip.emitSessionEvent("flip", assistantEvent("r2", defaultStep(2, T0 + 100)));
    expect(await readCacheStepReceipts(flip, "flip")).toHaveLength(0);
  });

  test("cache-step hydration and emission never touch trigger state, refusals, estimates, or pendingCompaction", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-isolation";
    await host.assemble(sessionId);

    // Pre-seed context log with a valid `cache-step` line plus a non-manual compact
    // line from an earlier run to prove hydration still reads compact only.
    const logDir = join(host.stateDirectory, "context-log");
    await mkdir(logDir, { recursive: true });
    const seedCacheStep: CacheStepReceipt = {
      kind: "cache-step",
      harness: "dsh",
      source: "history",
      sessionId,
      seq: 1,
      at: new Date(T0).toISOString(),
      endedAtMs: T0,
      modelKey: "deepseek/deepseek-chat",
      input: 10,
      cacheRead: 5,
      cacheWrite: null,
      costUsd: null,
      sameModel: false,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
      prefixTotalTokensEst: 20,
      msSincePrevStep: null,
      cacheTtlMs: null,
    };
    await writeFile(
      join(logDir, `${sessionId}.log`),
      `${JSON.stringify(seedCacheStep)}\n${JSON.stringify({
        kind: "compact",
        trigger: "ratio",
        at: new Date(T0).toISOString(),
        summarized: 90000,
        engine: "shaped",
        summaryTokens: null,
      })}\n`,
      "utf8",
    );

    const runtime = sharedDshRuntime();
    await ensureSessionHydrated(host.stateDirectory, runtime, sessionId);
    expect(sessionRuntime(runtime, sessionId).triggerState.fired).toEqual({ ratio: 90000 });
    expect(runtime.refusals.has(sessionId)).toBe(false);
    expect(sessionRuntime(runtime, sessionId).lastCompactionFailure).toBeNull();

    // Live emission on top leaves all decision fields identical to a
    // telemetry-free direct `dispatchSessionEvent` twin running the same feed.
    const twinRuntime = createDshRuntime();
    const twinSessionId = "dsh-live-decision-twin";
    const liveSessionId = "dsh-live-decision-live";
    await host.assemble(liveSessionId);
    const feedEvent = assistantEvent("reply", {
      ...defaultStep(50, T0 + 1000),
      cacheReadTokens: 33,
      cacheWriteTokens: 12,
    });
    await host.stream(
      loopRequest({
        sessionId: liveSessionId,
        messages: [textMessage("user", "decision parity")],
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(liveSessionId, feedEvent);
    await dispatchSessionEvent(
      { id: twinSessionId },
      structuredClone(feedEvent),
      {
        stateDirectory: host.stateDirectory,
        isBrainAvailable: () => true,
        reportReceiptFailure: () => undefined,
        config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
      },
      twinRuntime,
    );
    expect(snapshotDecisionFields(sessionRuntime(runtime, liveSessionId))).toEqual(
      snapshotDecisionFields(sessionRuntime(twinRuntime, twinSessionId)),
    );
    expect(await readCacheStepReceipts(host, liveSessionId)).toHaveLength(1);
    expect(await readCacheStepReceipts(host, twinSessionId)).toHaveLength(0);
  });

  test("commits baseline synchronously before appendReceipt so interleaved writes never regress prefix comparisons", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-race";
    await host.assemble(sessionId);

    const systemMessage = textMessage("system", "s");
    const userOne = textMessage("user", "first");
    const assistantOne = textMessage("assistant", "second");
    const userTwo = textMessage("user", "third");

    const entered = deferred();
    receiptControl.holdNextCacheStep = true;
    receiptControl.entered = entered.resolve;

    await host.stream(
      loopRequest({
        sessionId,
        messages: [systemMessage, userOne],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    const firstEmit = host.emitSessionEvent(sessionId, assistantEvent("r1", defaultStep(1, T0)));
    await entered.promise;

    // Step 2 finishes and writes while step 1's `appendReceipt` is still gated.
    await host.stream(
      loopRequest({
        sessionId,
        messages: [systemMessage, userOne, assistantOne, userTwo],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("r2", defaultStep(2, T0 + 300)));

    receiptControl.release?.();
    await firstEmit;

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(2);
    const step2 = receipts.find(entry => entry.seq === 2);
    expect(step2?.msSincePrevStep).toBe(300);
    expect(step2?.prefixCommonTokensEst).toBe(sumExpectedTokens([systemMessage, userOne]));
    expect(step2?.sameModel).toBe(true);

    // Session baseline still belongs to step 2 (never regressed by late step 1 write).
    const runtime = sharedDshRuntime();
    expect(sessionRuntime(runtime, sessionId).lastCacheStepSeq).toBe(2);
  });

  test("reports cache-step write failures once per session without consuming reportedReceiptFailures slot", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-write-fail";
    await host.assemble(sessionId);
    receiptControl.failCacheSteps = true;

    for (let index = 1; index <= 2; index += 1) {
      await host.stream(
        loopRequest({
          sessionId,
          messages: [textMessage("user", `step ${index}`)],
          tools: null,
          provider: null,
          model: null,
          system: null,
          purpose: null,
          marked: true,
        }),
      );
      await host.emitSessionEvent(sessionId, assistantEvent("r", defaultStep(index, T0 + index)));
    }

    expect(receiptControl.failCacheSteps).toBe(true);
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(0);
    const warnings = host.loggerWarn.mock.calls.map(call => String(call[0]));
    expect(warnings.filter(line => line.includes("cache-step"))).toHaveLength(1);

    const runtime = sharedDshRuntime();
    expect(runtime.reportedReceiptFailures.has(sessionId)).toBe(false);

    // Once writes recover, subsequent steps record cleanly and chain baselines.
    receiptControl.failCacheSteps = false;
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "recovered")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("r", defaultStep(3, T0 + 3000)));
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(1);
  });

  test("normalizes DSH tool-call, image, file, developer, and unknown blocks identically to harvester rules", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-parts";
    await host.assemble(sessionId);

    const mixed = [
      { role: "system", content: [{ type: "text", text: "system text" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking", signature: "volatile-sig" },
          { type: "tool-call", id: "tc1", name: "bash", arguments: '{"cmd":"ls"}' },
          { type: "tool-call", id: "tc2", name: "calc", arguments: { x: 2, y: 3 } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "text", text: "ok" },
          {
            type: "image",
            attachment: { attachmentId: "att-1", bytes: 2048 },
            offloaded: true,
          },
          { type: "file", attachment: { name: "notes.md", attachmentId: "att-2", bytes: 512 } },
        ],
      },
      { role: "developer", content: [{ type: "tool-addition", toolName: "extra-tool" }] },
    ];

    await host.stream(
      loopRequest({
        sessionId,
        messages: mixed,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("done", defaultStep(1, T0)));

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(sumExpectedTokens(mixed));

    // Signature changes when tool-call arguments change even though token count
    // might be similar: next step with different argument breaks prefix at it.
    const changed = structuredClone(mixed) as Array<Record<string, unknown>>;
    const assistantBlocks = changed[1]?.content as Array<Record<string, unknown>>;
    assistantBlocks[1] = {
      type: "tool-call",
      id: "tc1",
      name: "bash",
      arguments: '{"cmd":"pwd"}',
    };
    await host.stream(
      loopRequest({
        sessionId,
        messages: changed,
        tools: TOOLS_A,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("done2", defaultStep(2, T0 + 1000)));

    const receipts2 = await readCacheStepReceipts(host, sessionId);
    expect(receipts2).toHaveLength(2);
    expect(receipts2[1]?.prefixCommonTokensEst).toBe(
      sumExpectedTokens([{ role: "system", content: [{ type: "text", text: "system text" }] }]),
    );
  });

  test("stale generation (isCurrent false) neither captures pending baselines nor emits receipts", async () => {
    const stateDirectory = await makeTempDir("dsh-cache-step-stale-");
    const handlers = new Map<string, Handler[]>();
    const context = {
      on: (event: string, handler: Handler) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    } as unknown as Context;
    const runtime = createDshRuntime();
    const deps: DshCacheStepDeps = {
      stateDirectory,
      enabled: true,
      configForSession: undefined,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      isCurrent: () => false,
    };
    registerDshCacheStepStream(context, deps, runtime);
    const emit = createDshCacheStepEmitter(deps, runtime);

    const options = loopRequest({
      sessionId: "stale-session",
      messages: [textMessage("user", "stale gen")],
      tools: null,
      provider: null,
      model: null,
      system: null,
      purpose: null,
      marked: true,
    });
    for (const handler of handlers.get("llm/stream") ?? []) {
      handler(options, () => (async function* empty(): AsyncGenerator<StreamChunk> {})());
    }
    expect(sessionRuntime(runtime, "stale-session").cacheStepContext).toBeNull();

    expect(handlers.get("session/event")).toBeUndefined();
    await emit({ id: "stale-session" }, assistantEvent("r", defaultStep(1, T0)));

    const read = await readReceipts(join(stateDirectory, "context-log"), "stale-session");
    if (!read.ok) throw new Error("readReceipts failed");
    expect(read.value).toEqual([]);
  });

  test("monotonic seq replay guard ignores old events without consuming a newer pending baseline", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-seq-guard";
    await host.assemble(sessionId);

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "step one outbound")],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("s1", defaultStep(10, T0)));

    // Capture step 2 outbound baseline.
    await host.stream(
      loopRequest({
        sessionId,
        messages: [
          textMessage("user", "step one outbound"),
          textMessage("user", "step two extra input"),
        ],
        tools: null,
        provider: null,
        model: null,
        system: null,
        purpose: null,
        marked: true,
      }),
    );

    // Stale replayed event with seq 5 (< `lastCacheStepSeq` 10) and far-future time:
    // must be ignored without consuming step 2's pending baseline.
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("stale replay", { ...defaultStep(5, T0 + 999_999), inputTokens: 999 }),
    );
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(1);

    // Real step 2 completion still pairs with step 2's captured outbound baseline.
    await host.emitSessionEvent(sessionId, assistantEvent("s2", defaultStep(11, T0 + 2000)));
    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(2);
    expect(receipts[1]).toMatchObject({
      seq: 11,
      endedAtMs: T0 + 2000,
      msSincePrevStep: 2000,
      prefixCommonTokensEst: sumExpectedTokens([textMessage("user", "step one outbound")]),
      prefixTotalTokensEst: sumExpectedTokens([
        textMessage("user", "step one outbound"),
        textMessage("user", "step two extra input"),
      ]),
    });
  });

  test("keeps pending baselines, prefix comparisons, and receipt logs isolated across interleaved sessions", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionA = "dsh-live-session-a";
    const sessionB = "dsh-live-session-b";
    await host.assemble(sessionA);
    await host.assemble(sessionB);

    const sessionAFirstMessages = [
      textMessage("system", "prompt A"),
      textMessage("user", "alpha question"),
    ];
    const sessionBFirstMessages = [
      textMessage("system", "prompt B longer"),
      textMessage("user", "beta question one"),
    ];
    await host.stream(
      loopRequest({
        sessionId: sessionA,
        messages: sessionAFirstMessages,
        tools: null,
        provider: "deepseek",
        model: "model-a",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.stream(
      loopRequest({
        sessionId: sessionB,
        messages: sessionBFirstMessages,
        tools: null,
        provider: "deepseek",
        model: "model-b",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(
      sessionB,
      assistantEvent("b reply", { ...defaultStep(1, T0), model: "model-b" }),
    );
    await host.emitSessionEvent(
      sessionA,
      assistantEvent("a reply", { ...defaultStep(2, T0 + 100), model: "model-a" }),
    );

    const receiptsAFirst = await readCacheStepReceipts(host, sessionA);
    const receiptsBFirst = await readCacheStepReceipts(host, sessionB);
    expect(receiptsAFirst).toHaveLength(1);
    expect(receiptsBFirst).toHaveLength(1);
    expect(receiptsAFirst[0]).toMatchObject({
      sessionId: sessionA,
      modelKey: "deepseek/model-a",
      msSincePrevStep: null,
      prefixTotalTokensEst: sumExpectedTokens(sessionAFirstMessages),
    });
    expect(receiptsBFirst[0]).toMatchObject({
      sessionId: sessionB,
      modelKey: "deepseek/model-b",
      msSincePrevStep: null,
      prefixTotalTokensEst: sumExpectedTokens(sessionBFirstMessages),
    });

    // Second round interleaved in the opposite completion order.
    const sessionASecondMessages = [
      ...sessionAFirstMessages,
      textMessage("user", "alpha followup"),
    ];
    const sessionBSecondMessages = [
      textMessage("system", "prompt B longer"),
      textMessage("user", "beta rewritten"),
    ];
    await host.stream(
      loopRequest({
        sessionId: sessionA,
        messages: sessionASecondMessages,
        tools: null,
        provider: "deepseek",
        model: "model-a",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.stream(
      loopRequest({
        sessionId: sessionB,
        messages: sessionBSecondMessages,
        tools: null,
        provider: "deepseek",
        model: "model-b",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(
      sessionA,
      assistantEvent("a2", { ...defaultStep(3, T0 + 900), model: "model-a" }),
    );
    await host.emitSessionEvent(
      sessionB,
      assistantEvent("b2", { ...defaultStep(4, T0 + 800), model: "model-b" }),
    );

    const receiptsASecond = await readCacheStepReceipts(host, sessionA);
    const receiptsBSecond = await readCacheStepReceipts(host, sessionB);
    expect(receiptsASecond).toHaveLength(2);
    expect(receiptsBSecond).toHaveLength(2);
    expect(receiptsASecond[1]).toMatchObject({
      msSincePrevStep: 800,
      prefixCommonTokensEst: sumExpectedTokens(sessionAFirstMessages),
      prefixTotalTokensEst: sumExpectedTokens(sessionASecondMessages),
    });
    expect(receiptsBSecond[1]).toMatchObject({
      msSincePrevStep: 800,
      prefixCommonTokensEst: sumExpectedTokens([textMessage("system", "prompt B longer")]),
      prefixTotalTokensEst: sumExpectedTokens(sessionBSecondMessages),
    });
  });

  test("write-failure notice budget is per session so one session never silences another", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionOne = "dsh-live-fail-s1";
    const sessionTwo = "dsh-live-fail-s2";
    await host.assemble(sessionOne);
    await host.assemble(sessionTwo);
    receiptControl.failCacheSteps = true;

    for (const sessionId of [sessionOne, sessionTwo]) {
      for (let index = 1; index <= 2; index += 1) {
        await host.stream(
          loopRequest({
            sessionId,
            messages: [textMessage("user", `u ${sessionId} ${index}`)],
            tools: null,
            provider: null,
            model: null,
            system: null,
            purpose: null,
            marked: true,
          }),
        );
        await host.emitSessionEvent(sessionId, assistantEvent("r", defaultStep(index, T0 + index)));
      }
    }

    const warnings = host.loggerWarn.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes("cache-step"));
    expect(warnings).toHaveLength(2);
    expect(warnings.some(line => line.includes(sessionOne))).toBe(true);
    expect(warnings.some(line => line.includes(sessionTwo))).toBe(true);
  });

  test("normalizes stale globalThis SessionRuntime entries lacking cache-step fields via sessionRuntime backfill", () => {
    const runtime = sharedDshRuntime();
    const session = sessionRuntime(runtime, "legacy-dsh");
    const legacy = session as unknown as Record<string, unknown>;
    delete legacy.cacheStepContext;
    delete legacy.lastCacheStepBaseline;
    delete legacy.lastCacheStepSeq;
    delete legacy.cacheStepFailureReported;
    session.lastEstimate = 4321;

    const restored = sessionRuntime(runtime, "legacy-dsh");
    expect(restored.cacheStepContext).toBeNull();
    expect(restored.lastCacheStepBaseline).toBeNull();
    expect(restored.lastCacheStepSeq).toBeNull();
    expect(restored.cacheStepFailureReported).toBe(false);
    expect(restored.lastEstimate).toBe(4321);
  });

  test("clears pending baseline on assistant/attempt so a later uncaptured assistant/message never mis-pairs", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-attempt-reset";
    await host.assemble(sessionId);

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "failed attempt outbound")],
        tools: TOOLS_A,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, {
      type: "assistant/attempt",
      seq: 1,
      time: T0 + 50,
      data: { turn: 1, step: 1, stream: [] },
    });
    expect(sessionRuntime(sharedDshRuntime(), sessionId).cacheStepContext).toBeNull();

    await host.emitSessionEvent(
      sessionId,
      assistantEvent("injected after attempt", defaultStep(2, T0 + 100)),
    );
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(0);
    expect(sessionRuntime(sharedDshRuntime(), sessionId).lastCacheStepBaseline).toBeNull();
  });

  test("clears pending baseline on turn/end through session observers so an aborted turn never leaks into the next", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-turn-end-reset";
    await host.assemble(sessionId);

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "turn one aborted outbound")],
        tools: TOOLS_A,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, {
      type: "turn/end",
      seq: 2,
      time: T0 + 100,
      data: { turn: 1, reason: { kind: "aborted" } },
    });
    expect(sessionRuntime(sharedDshRuntime(), sessionId).cacheStepContext).toBeNull();

    await host.emitSessionEvent(sessionId, {
      ...assistantEvent("injected after turn end", { ...defaultStep(3, T0 + 200), turn: 2 }),
    });
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(0);
    expect(sessionRuntime(sharedDshRuntime(), sessionId).lastCacheStepBaseline).toBeNull();
  });

  test("clears pending baseline on a marked purpose-tagged request without dropping an intervening unmarked auxiliary stream", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-purpose-reset";
    await host.assemble(sessionId);
    const messages = [textMessage("user", "main loop outbound")];
    const mainRequest = loopRequest({
      sessionId,
      messages,
      tools: TOOLS_A,
      provider: "deepseek",
      model: "deepseek-chat",
      system: null,
      purpose: null,
      marked: true,
    });

    // Interleaved UNMARKED auxiliary stream on the same sessionId must NOT
    // clobber a main-loop capture in flight between llm/stream and response.
    await host.stream(mainRequest);
    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "auxiliary summary prompt")],
        tools: null,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: "compaction",
        marked: false,
      }),
    );
    await host.emitSessionEvent(sessionId, assistantEvent("ok", defaultStep(1, T0)));
    const kept = await readCacheStepReceipts(host, sessionId);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.prefixTotalTokensEst).toBe(sumExpectedTokens(messages));

    // Marked loop request carrying a purpose must clear any stale capture.
    await host.stream(mainRequest);
    await host.stream(
      loopRequest({
        sessionId,
        messages,
        tools: TOOLS_A,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: "compaction",
        marked: true,
      }),
    );
    expect(sessionRuntime(sharedDshRuntime(), sessionId).cacheStepContext).toBeNull();
    await host.emitSessionEvent(sessionId, assistantEvent("uncaptured", defaultStep(2, T0 + 100)));
    expect(await readCacheStepReceipts(host, sessionId)).toHaveLength(1);
  });

  test("pairs a retried step with the retry capture after assistant/attempt, never the failed attempt baseline", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-retry-pair";
    await host.assemble(sessionId);

    await host.stream(
      loopRequest({
        sessionId,
        messages: [textMessage("user", "first attempt only")],
        tools: null,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(sessionId, {
      type: "assistant/attempt",
      seq: 1,
      time: T0 + 40,
      data: { turn: 1, step: 1, stream: [] },
    });

    const retryMessages = [
      textMessage("user", "first attempt only"),
      textMessage("user", "retry context grew after durable update"),
    ];
    await host.stream(
      loopRequest({
        sessionId,
        messages: retryMessages,
        tools: null,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    await host.emitSessionEvent(
      sessionId,
      assistantEvent("retried ok", { ...defaultStep(2, T0 + 500), turn: 1, step: 1 }),
    );

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.seq).toBe(2);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(sumExpectedTokens(retryMessages));
  });

  test("emits for empty-content max-tokens assistant/message with reported usage, matching harvester parity", async () => {
    const host = await setupPlugin({
      contextManagementEnabled: true,
      preambleRefreshEnabled: null,
      projectConfig: null,
      brainAvailable: true,
    });
    const sessionId = "dsh-live-empty-content";
    await host.assemble(sessionId);
    const messages = [textMessage("user", "write until max tokens")];
    await host.stream(
      loopRequest({
        sessionId,
        messages,
        tools: TOOLS_A,
        provider: "deepseek",
        model: "deepseek-chat",
        system: null,
        purpose: null,
        marked: true,
      }),
    );
    const emptyEvent = assistantEvent("", {
      ...defaultStep(1, T0),
      inputTokens: 120,
      cacheReadTokens: 64,
      cacheWriteTokens: 0,
    });
    const data = emptyEvent.data as Record<string, unknown>;
    const message = data.message as Record<string, unknown>;
    data.message = { ...message, content: [] };
    await host.emitSessionEvent(sessionId, emptyEvent);

    const receipts = await readCacheStepReceipts(host, sessionId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      input: 120,
      cacheRead: 64,
      cacheWrite: 0,
      prefixTotalTokensEst: sumExpectedTokens(messages),
    });
  });
});

function normalizeExpectedParts(content: readonly unknown[]): readonly unknown[] {
  return content.map(block => {
    if (typeof block !== "object" || block === null) {
      return { type: "text", text: canonicalJson(block) };
    }
    const record = block as Record<string, unknown>;
    if (
      (record.type === "text" || record.type === "reasoning")
      && typeof record.text === "string"
    ) {
      return { type: record.type, text: record.text };
    }
    if (record.type === "tool-call") {
      return {
        type: "tool-call",
        id: typeof record.id === "string" ? record.id : "",
        name: typeof record.name === "string" ? record.name : "",
        input:
          typeof record.arguments === "string" ? record.arguments : canonicalJson(record.arguments),
      };
    }
    if (
      record.type === "image"
      && typeof record.attachment === "object"
      && record.attachment !== null
    ) {
      const attachment = record.attachment as Record<string, unknown>;
      const id = typeof attachment.attachmentId === "string" ? attachment.attachmentId : "";
      const bytes = typeof attachment.bytes === "number" ? attachment.bytes : 0;
      return {
        type: "text",
        text: `[image id=${id} bytes=${bytes}${record.offloaded === true ? " offloaded" : ""}]`,
      };
    }
    if (
      record.type === "file"
      && typeof record.attachment === "object"
      && record.attachment !== null
    ) {
      const attachment = record.attachment as Record<string, unknown>;
      const name = typeof attachment.name === "string" ? attachment.name : "";
      const id = typeof attachment.attachmentId === "string" ? attachment.attachmentId : "";
      const bytes = typeof attachment.bytes === "number" ? attachment.bytes : 0;
      return {
        type: "text",
        text: `[file name=${canonicalJson(name)} bytes=${bytes} id=${id}]`,
      };
    }
    return { type: "text", text: canonicalJson(block) };
  });
}

function sumExpectedTokens(messages: readonly Record<string, unknown>[]): number {
  return messages.reduce((total, message) => {
    const role = typeof message.role === "string" ? message.role : "user";
    const content = Array.isArray(message.content) ? message.content : [];
    return total + cacheMessageFromParts(role, normalizeExpectedParts(content)).tokens;
  }, 0);
}

function snapshotDecisionFields(session: ReturnType<typeof sessionRuntime>) {
  return {
    triggerState: structuredClone(session.triggerState),
    lastEstimate: session.lastEstimate,
    contextWindow: session.contextWindow,
    lastStepCacheRead: session.lastStepCacheRead,
    pendingCompaction: session.pendingCompaction === null ? null : { ...session.pendingCompaction },
    compactionInFlight: session.compactionInFlight,
    pruneInFlight: session.pruneInFlight,
    lastPruneTokens: session.lastPruneTokens,
    lastCompactionFailure: session.lastCompactionFailure,
    preambleRefreshPending: session.preambleRefreshPending,
    brainUpdateActivity: structuredClone(session.brainUpdateActivity),
  };
}

async function flushReceiptWrites(): Promise<void> {
  while (true) {
    if (receiptControl.pendingWrites.size > 0) {
      await Promise.all([...receiptControl.pendingWrites]);
    }
    // Let chained FIFO continuations enqueue their next `appendReceipt` call
    // into `pendingWrites` before re-checking for quiescence.
    await new Promise(resolve => setTimeout(resolve, 0));
    if (receiptControl.pendingWrites.size === 0) return;
  }
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  const gate = Promise.withResolvers<void>();
  return { promise: gate.promise, resolve: () => gate.resolve() };
}
