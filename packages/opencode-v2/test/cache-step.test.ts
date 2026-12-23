import { isCacheStepReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  countRequestMessagesTokens,
  type RequestMessage,
} from "@jwitmann/vcc-brain-core/context/tokens";
import { vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";
import { registerContextHook } from "../src/context.ts";
import type { ContextManagementConfig } from "../src/context-config.ts";
import { dispatchEvent, registerCompletionTrigger, registerStepTracking } from "../src/events.ts";
import {
  type ContextManagementDeps,
  createContextRuntime,
  ensureSessionHydrated,
  sessionRuntime,
} from "../src/runtime.ts";

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    access: memoryFileSystem.promises.access,
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
    readdir: memoryFileSystem.promises.readdir,
    rename: memoryFileSystem.promises.rename,
    rm: memoryFileSystem.promises.rm,
    stat: memoryFileSystem.promises.stat,
    unlink: memoryFileSystem.promises.unlink,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

const SESSION = "ses_cache_step";
const STATE = "/home/.vcc-brain/state";
let nextHarnessId = 1;
const T0 = 1_700_000_000_000;

const CONFIG: ContextManagementConfig = {
  enabled: true,
  ratio: 0.95,
  hardCapTokens: 1_000_000,
  keepRecentTurns: 3,
  compactOnComplete: true,
  compactFloorTokens: 50_000,
  omissionRetentionDays: 30,
  omissionMaxBytes: 32 * 1024 * 1024,
  omissionMaxPayloads: 2000,
};

type HarnessOptions = {
  readonly brainAvailable: boolean;
  readonly current: boolean;
  readonly catalog: readonly unknown[] | null;
  readonly config: ContextManagementConfig;
};

type TextMessage = {
  readonly role: RequestMessage["role"];
  readonly content: readonly Record<string, unknown>[];
};

type ContextOverrides = {
  readonly sessionID?: string;
  readonly model?: { readonly id: string; readonly providerID: string };
  readonly system?: readonly { readonly type: "text"; readonly text: string }[];
  readonly messages?: readonly TextMessage[];
  readonly tools?: Record<string, { description: string; input: Record<string, unknown> }>;
};

function defaultCatalog(): readonly unknown[] {
  return [
    {
      id: "claude-sonnet-4",
      limit: { context: 100_000 },
      settings: { cache: { ttl: "5m" } },
    },
  ];
}

function textMessage(role: RequestMessage["role"], text: string): TextMessage {
  return { role, content: [{ type: "text", text }] };
}

function localTokensOfContext(event: {
  readonly system: readonly { readonly text: string }[];
  readonly messages: readonly TextMessage[];
}): number {
  const systemMessages: RequestMessage[] = event.system.map(part => ({
    role: "system",
    content: [{ type: "text", text: part.text }],
  }));
  const requestMessages: RequestMessage[] = event.messages.map(message => ({
    role: message.role,
    content: message.content,
  }));
  return countRequestMessagesTokens([...systemMessages, ...requestMessages]);
}

function createHarness(options: HarnessOptions) {
  const sessionHook = vi.fn();
  const listModels = vi.fn(async () => {
    if (options.catalog === null) {
      throw new Error("catalog unavailable");
    }
    return { data: options.catalog };
  });
  const context = {
    session: { hook: sessionHook },
    model: { list: listModels },
  };
  const runtime = createContextRuntime();
  const stateDirectory = `${STATE}/h${nextHarnessId}`;
  nextHarnessId += 1;
  const state = { brainAvailable: options.brainAvailable, current: options.current };
  const reportReceiptFailure = vi.fn();
  const requestCompaction = vi.fn(() => true);
  const deps: ContextManagementDeps = {
    config: options.config,
    stateDirectory,
    requestCompaction,
    isBrainAvailable: () => state.brainAvailable,
    reportReceiptFailure,
    isCurrent: () => state.current,
  };
  registerContextHook(context as never, deps, runtime);

  const contextHook = (): ((event: unknown) => Promise<void>) => {
    const callback = sessionHook.mock.calls[0]?.[1];
    if (typeof callback !== "function") {
      throw new Error("context hook was not registered");
    }
    return callback as (event: unknown) => Promise<void>;
  };

  const callContext = async (
    overrides: ContextOverrides | null,
  ): Promise<ReturnType<typeof contextEvent>> => {
    const event = contextEvent(overrides);
    await contextHook()(event);
    return event;
  };

  return {
    stateDirectory,
    context,
    runtime,
    deps,
    state,
    reportReceiptFailure,
    requestCompaction,
    callContext,
    readAll: () => readSessionReceipts(SESSION, stateDirectory),
    readSteps: () => readCacheStepReceipts(SESSION, stateDirectory),
    readStepsFor: (sessionID: string) => readCacheStepReceipts(sessionID, stateDirectory),
  };
}

function contextEvent(overrides: ContextOverrides | null) {
  const model = overrides?.model ?? { id: "claude-sonnet-4", providerID: "anthropic" };
  return {
    sessionID: overrides?.sessionID ?? SESSION,
    agent: "build",
    model,
    system: structuredClone(
      overrides?.system ?? [
        { type: "text", text: "base system" },
        { type: "text", text: "brain preamble" },
      ],
    ),
    messages: structuredClone(overrides?.messages ?? [textMessage("user", "hello world")]),
    options: {},
    tools: structuredClone(
      overrides?.tools ?? {
        read: {
          description: "Read a file",
          input: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ),
  };
}

function stepEnded(
  seq: number | null,
  created: number,
  overrides: {
    readonly sessionID?: string;
    readonly input?: number;
    readonly cacheRead?: number | null;
    readonly cacheWrite?: number | null;
    readonly cost?: number | null;
  } | null,
) {
  const data: Record<string, unknown> = {
    sessionID: overrides?.sessionID ?? SESSION,
    assistantMessageID: `msg_${seq ?? "x"}_${created}`,
    finish: "stop",
    cost: overrides?.cost === undefined ? 0.0123 : overrides.cost,
    tokens: {
      input: overrides?.input ?? 120,
      output: 40,
      reasoning: 5,
      cache: {
        read: overrides?.cacheRead === undefined ? 300 : overrides.cacheRead,
        write: overrides?.cacheWrite === undefined ? 50 : overrides.cacheWrite,
      },
    },
  };
  const envelope: Record<string, unknown> = {
    id: `evt_${created}_${seq}`,
    type: "session.step.ended",
    created,
    data,
  };
  if (seq !== null) {
    envelope.durable = { aggregateID: overrides?.sessionID ?? SESSION, seq, version: 1 };
  }
  return envelope;
}

function drainStream(
  harness: ReturnType<typeof createHarness>,
  items: readonly unknown[],
): Promise<void> {
  let markDrained: () => void = () => undefined;
  const drained = new Promise<void>(resolve => {
    markDrained = resolve;
  });
  let cursor = 0;
  const iterator: AsyncIterableIterator<unknown> = {
    next: () => {
      if (cursor < items.length) {
        const value = items[cursor];
        cursor += 1;
        return Promise.resolve({ value, done: false });
      }
      markDrained();
      return Promise.resolve({ value: undefined, done: true });
    },
    return: () => {
      markDrained();
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  const context = {
    ...harness.context,
    event: { subscribe: () => iterator },
  };
  registerCompletionTrigger(context as never, harness.deps, harness.runtime);
  return drained;
}

async function readSessionReceipts(sessionID: string, stateDirectory: string) {
  const result = await readReceipts(`${stateDirectory}/context-log`, sessionID);
  if (!result.ok) {
    throw new Error("readReceipts failed");
  }
  return result.value;
}

async function readCacheStepReceipts(sessionID: string, stateDirectory: string) {
  return (await readSessionReceipts(sessionID, stateDirectory)).filter(isCacheStepReceipt);
}

function validOptions(overrides: Partial<HarnessOptions> | null): HarnessOptions {
  return {
    brainAvailable: overrides?.brainAvailable ?? true,
    current: overrides?.current ?? true,
    catalog: overrides?.catalog === undefined ? defaultCatalog() : overrides.catalog,
    config: overrides?.config ?? CONFIG,
  };
}

beforeEach(() => {
  vol.reset();
});

test("emits one live cache-step per finished primary step with exact 19-key schema, envelope seq/created, and subscription cost 0", async () => {
  const harness = createHarness(validOptions(null));
  await harness.callContext(null);
  await drainStream(harness, [
    stepEnded(7, T0, { input: 120, cacheRead: 0, cacheWrite: 900, cost: 0 }),
  ]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  const receipt = receipts[0];
  if (receipt === undefined) {
    throw new Error("expected one cache-step receipt");
  }
  expect(Object.keys(receipt)).toHaveLength(19);
  expect(isCacheStepReceipt(receipt)).toBe(true);
  expect(receipt).toMatchObject({
    kind: "cache-step",
    harness: "opencode",
    source: "live",
    sessionId: SESSION,
    seq: 7,
    at: new Date(T0).toISOString(),
    endedAtMs: T0,
    modelKey: "anthropic/claude-sonnet-4",
    input: 120,
    cacheRead: 0,
    cacheWrite: 900,
    costUsd: 0,
    sameModel: false,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 0,
    msSincePrevStep: null,
    cacheTtlMs: 300_000,
  });
  const expectedTotal = localTokensOfContext({
    system: [{ text: "base system" }, { text: "brain preamble" }],
    messages: [textMessage("user", "hello world")],
  });
  expect(receipt.prefixTotalTokensEst).toBe(expectedTotal);
  expect(receipt.prefixTotalTokensEst).toBeGreaterThan(0);
});

test("keeps modelKey single-prefixed when model.id already includes providerID", async () => {
  const harness = createHarness(validOptions(null));
  await harness.callContext({
    model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
  });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.modelKey).toBe("anthropic/claude-sonnet-4");
  expect(receipts[0]?.seq).toBe(1);
  expect(receipts[0]?.cacheTtlMs).toBe(300_000);
});

test("compares consecutive steps on model, system, time gap, and common prefix through middle cut and edits", async () => {
  const harness = createHarness(validOptions(null));
  await harness.callContext({
    system: [{ type: "text", text: "S1" }],
    messages: [textMessage("user", "first question"), textMessage("assistant", "first answer")],
  });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  await harness.callContext({
    system: [{ type: "text", text: "S1" }],
    messages: [
      textMessage("user", "first question"),
      textMessage("assistant", "edited second answer"),
    ],
  });
  await drainStream(harness, [stepEnded(2, T0 + 4_000, null)]);

  await harness.callContext({
    system: [{ type: "text", text: "S1" }],
    messages: [textMessage("assistant", "edited second answer")],
  });
  await drainStream(harness, [stepEnded(3, T0 + 9_000, null)]);

  await harness.callContext({
    system: [{ type: "text", text: "S2 changed" }],
    messages: [textMessage("assistant", "edited second answer")],
  });
  await drainStream(harness, [stepEnded(4, T0 + 10_000, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(4);
  expect(receipts[0]?.msSincePrevStep).toBeNull();
  expect(receipts[0]?.prefixCommonTokensEst).toBe(0);

  const systemTokens = countRequestMessagesTokens([
    { role: "system", content: [{ type: "text", text: "S1" }] },
  ]);
  const systemAndUserTokens = countRequestMessagesTokens([
    { role: "system", content: [{ type: "text", text: "S1" }] },
    { role: "user", content: [{ type: "text", text: "first question" }] },
  ]);
  const second = receipts[1];
  expect(second?.sameModel).toBe(true);
  expect(second?.systemChanged).toBe(false);
  expect(second?.toolsChanged).toBe(false);
  expect(second?.msSincePrevStep).toBe(4_000);
  expect(second?.prefixCommonTokensEst).toBe(systemAndUserTokens);
  expect(second?.prefixCommonTokensEst ?? 0).toBeLessThan(second?.prefixTotalTokensEst ?? 0);

  // Middle cut removing the user turn: unchanged prefix runs through the cut
  // up to the assistant shift (system tokens only, not 0 and not prior total).
  const third = receipts[2];
  expect(third?.sameModel).toBe(true);
  expect(third?.systemChanged).toBe(false);
  expect(third?.msSincePrevStep).toBe(5_000);
  expect(third?.prefixCommonTokensEst).toBe(systemTokens);

  const fourth = receipts[3];
  expect(fourth?.sameModel).toBe(true);
  expect(fourth?.systemChanged).toBe(true);
  expect(fourth?.msSincePrevStep).toBe(1_000);
  expect(fourth?.prefixCommonTokensEst).toBe(0);
});

test("captures outbound baseline after Brain trim replacements (context hook exit), not untrimmed history", async () => {
  const harness = createHarness(
    validOptions({ config: { ...CONFIG, ratio: 0.01, keepRecentTurns: 0 } }),
  );
  const big = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ".repeat(1500);
  const messages: TextMessage[] = [
    textMessage("user", "run the tool"),
    {
      role: "assistant",
      content: [{ type: "tool-call", id: "call_1", name: "read", input: { path: "a.txt" } }],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: big } },
      ],
    },
  ];
  const event = await harness.callContext({ messages });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  const untrimmed = localTokensOfContext({
    system: [{ text: "base system" }, { text: "brain preamble" }],
    messages,
  });
  const outbound = localTokensOfContext({
    system: event.system,
    messages: event.messages,
  });
  expect(outbound).toBeLessThan(untrimmed / 10);
  expect(receipts[0]?.prefixTotalTokensEst).toBe(outbound);
});

test("parses cache.ttl durations per host cacheLifetime rules and falls back to host 5m default or null", async () => {
  const cases: readonly { readonly ttl: unknown; readonly expected: number }[] = [
    { ttl: "500ms", expected: 500 },
    { ttl: "2s", expected: 2_000 },
    { ttl: "30m", expected: 1_800_000 },
    { ttl: "1h", expected: 3_600_000 },
    { ttl: "2d", expected: 172_800_000 },
    { ttl: "bogus", expected: 300_000 },
    { ttl: undefined, expected: 300_000 },
  ];
  for (const [index, item] of cases.entries()) {
    const sessionID = `ses_ttl_${index}`;
    const harness = createHarness(
      validOptions({
        catalog: [
          {
            id: "claude-sonnet-4",
            limit: { context: 100_000 },
            settings: { cache: { ttl: item.ttl } },
          },
        ],
      }),
    );
    await harness.callContext({ sessionID });
    await drainStream(harness, [stepEnded(1, T0, { sessionID })]);
    const receipts = await harness.readStepsFor(sessionID);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.cacheTtlMs).toBe(item.expected);
  }

  const missingModel = createHarness(validOptions({ catalog: [] }));
  await missingModel.callContext({ sessionID: "ses_no_model" });
  await drainStream(missingModel, [stepEnded(1, T0, { sessionID: "ses_no_model" })]);
  expect((await missingModel.readStepsFor("ses_no_model"))[0]?.cacheTtlMs).toBeNull();

  const failingCatalog = createHarness(validOptions({ catalog: null }));
  await failingCatalog.callContext({ sessionID: "ses_fail_cat" });
  await drainStream(failingCatalog, [stepEnded(1, T0, { sessionID: "ses_fail_cat" })]);
  const failingReceipts = await failingCatalog.readStepsFor("ses_fail_cat");
  expect(failingReceipts).toHaveLength(1);
  expect(failingReceipts[0]?.cacheTtlMs).toBeNull();
});

test("hashes outbound tools deterministically so toolsChanged is false on first step and tracks real changes", async () => {
  const toolsInitial = {
    write: {
      description: "Write file",
      input: { type: "object", properties: { b: { type: "number" }, a: { type: "string" } } },
    },
    read: {
      description: "Read file",
      input: { type: "object", properties: { path: { type: "string" } } },
    },
  };
  const toolsReordered = {
    read: {
      description: "Read file",
      input: { properties: { path: { type: "string" } }, type: "object" },
    },
    write: {
      description: "Write file",
      input: { properties: { a: { type: "string" }, b: { type: "number" } }, type: "object" },
    },
  };
  const toolsModified = {
    ...toolsReordered,
    read: { description: "Read file from disk", input: toolsReordered.read.input },
  };

  const harness = createHarness(validOptions(null));
  await harness.callContext({ tools: toolsInitial });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  await harness.callContext({ tools: toolsReordered });
  await drainStream(harness, [stepEnded(2, T0 + 1000, null)]);

  await harness.callContext({ tools: toolsModified });
  await drainStream(harness, [stepEnded(3, T0 + 2000, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(3);
  expect(receipts.map(r => r.toolsChanged)).toEqual([false, false, true]);
});

test("preserves null vs 0 cache counters and skips malformed step usage or missing envelope created", async () => {
  const harness = createHarness(validOptions(null));
  const noCacheObject = {
    type: "session.step.ended",
    created: T0,
    durable: { aggregateID: SESSION, seq: 1, version: 1 },
    data: {
      sessionID: SESSION,
      cost: 0,
      tokens: { input: 50, output: 10, reasoning: 0 },
    },
  };
  await harness.callContext(null);
  await drainStream(harness, [noCacheObject]);

  await harness.callContext(null);
  await drainStream(harness, [
    stepEnded(2, T0 + 100, { cacheRead: 0, cacheWrite: 0, cost: 0, input: -5 }),
  ]);

  await harness.callContext(null);
  await drainStream(harness, [stepEnded(3, Number.NaN, null)]);

  await harness.callContext(null);
  await drainStream(harness, [stepEnded(4, T0 + 300, { cacheRead: 0, cacheWrite: 0, cost: 0 })]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(2);
  expect(receipts[0]).toMatchObject({
    seq: 1,
    cacheRead: null,
    cacheWrite: null,
    costUsd: 0,
    input: 50,
  });
  expect(receipts[1]).toMatchObject({ seq: 4, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
  expect(receipts[1]?.msSincePrevStep).toBe(300);
});

test("gates emission on Brain availability, live generation, and a matching outbound context pass", async () => {
  const orphanHarness = createHarness(validOptions(null));
  await drainStream(orphanHarness, [stepEnded(1, T0, null)]);
  expect(await orphanHarness.readSteps()).toHaveLength(0);

  const noBrainHarness = createHarness(validOptions({ brainAvailable: false }));
  await noBrainHarness.callContext(null);
  noBrainHarness.state.brainAvailable = true;
  await drainStream(noBrainHarness, [stepEnded(2, T0, null)]);
  const noBrainReceipts = await noBrainHarness.readAll();
  expect(noBrainReceipts.filter(isCacheStepReceipt)).toHaveLength(0);
  expect(noBrainReceipts.some(r => r.kind === "refusal")).toBe(true);

  const lostBrain = createHarness(validOptions(null));
  await lostBrain.callContext(null);
  lostBrain.state.brainAvailable = false;
  await drainStream(lostBrain, [stepEnded(3, T0 + 10, null)]);
  lostBrain.state.brainAvailable = true;
  await drainStream(lostBrain, [stepEnded(4, T0 + 20, null)]);
  expect(await lostBrain.readSteps()).toHaveLength(0);

  const staleHarness = createHarness(validOptions(null));
  await staleHarness.callContext(null);
  staleHarness.state.current = false;
  await drainStream(staleHarness, [stepEnded(5, T0, null)]);
  expect(await staleHarness.readSteps()).toHaveLength(0);
});

test("never emits from dispatchEvent directly, step.failed events, or refresh-only registerStepTracking", async () => {
  const harness = createHarness(validOptions(null));
  await harness.callContext(null);

  await dispatchEvent(stepEnded(1, T0, null), harness.deps, harness.runtime);
  expect(await harness.readSteps()).toHaveLength(0);

  await drainStream(harness, [
    {
      type: "session.step.failed",
      created: T0 + 50,
      data: { sessionID: SESSION, error: { message: "provider down" } },
    },
  ]);
  expect(await harness.readSteps()).toHaveLength(0);

  const refreshOnly = createHarness(validOptions(null));
  await refreshOnly.callContext(null);
  const trackingContext = {
    event: {
      subscribe: () =>
        (async function* () {
          yield {
            type: "session.step.ended",
            data: {
              sessionID: SESSION,
              tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          };
        })(),
    },
  };
  registerStepTracking(trackingContext as never, refreshOnly.deps, refreshOnly.runtime);
  await vi.waitFor(() => {
    expect(sessionRuntime(refreshOnly.runtime, SESSION).lastStepTokens).not.toBeNull();
  });
  expect(await refreshOnly.readSteps()).toHaveLength(0);
});

test("emits at most once per durable step seq across replays and consumes pending context once", async () => {
  const harness = createHarness(validOptions(null));
  await harness.callContext(null);
  await drainStream(harness, [
    stepEnded(42, T0, null),
    stepEnded(42, T0, null),
    stepEnded(43, T0 + 500, null),
    stepEnded(7, T0 - 500, null),
  ]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.seq).toBe(42);

  await harness.callContext({ messages: [textMessage("user", "follow up question")] });
  await drainStream(harness, [stepEnded(44, T0 + 1_000, null)]);
  const after = await harness.readSteps();
  expect(after).toHaveLength(2);
  expect(after[1]?.seq).toBe(44);
  expect(after[1]?.msSincePrevStep).toBe(1_000);
});

test("media parts use compact deterministic placeholders and never tokenize base64", async () => {
  const base64Data = "iVBORw0KGgoAAAANSUhEUgAA".repeat(4_000);
  const harness = createHarness(validOptions(null));
  const makeMessages = (suffix: string): TextMessage[] => [
    {
      role: "user",
      content: [
        { type: "text", text: `describe ${suffix}` },
        {
          type: "media",
          media: {
            source: { type: "base64", data: `${base64Data}${suffix}`, mediaType: "image/png" },
          },
        },
      ],
    },
  ];
  await harness.callContext({ messages: makeMessages("one") });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  await harness.callContext({ messages: makeMessages("two") });
  await drainStream(harness, [stepEnded(2, T0 + 100, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(2);
  expect(receipts[0]?.prefixTotalTokensEst ?? 1_000_000).toBeLessThan(80);
  expect(receipts[1]?.prefixCommonTokensEst ?? 0).toBeGreaterThan(0);
  expect(receipts[1]?.prefixCommonTokensEst ?? 0).toBeLessThan(
    receipts[1]?.prefixTotalTokensEst ?? 0,
  );
});

test("surfaces cache-step write failure once per session on its own channel without burning trim/refusal failure budget", async () => {
  const harness = createHarness(validOptions(null));
  vol.mkdirSync(harness.stateDirectory, { recursive: true });
  vol.writeFileSync(`${harness.stateDirectory}/context-log`, "blocker");

  await harness.callContext(null);
  await drainStream(harness, [stepEnded(1, T0, null)]);

  await harness.callContext({ messages: [textMessage("user", "second request")] });
  await drainStream(harness, [stepEnded(2, T0 + 100, null)]);

  expect(harness.reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(harness.reportReceiptFailure).toHaveBeenCalledWith(SESSION, "cache-step");
  expect(harness.runtime.reportedReceiptFailures.has(SESSION)).toBe(false);
  expect((await readReceipts(`${harness.stateDirectory}/context-log`, SESSION)).ok).toBe(false);
});

test("leaves trigger, estimator, and compaction decision state identical to telemetry-disabled behavior", async () => {
  const trimConfig: ContextManagementConfig = {
    ...CONFIG,
    ratio: 0.01,
    hardCapTokens: 200_000,
    keepRecentTurns: 0,
  };
  const big = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ".repeat(1500);
  const messages: TextMessage[] = [
    textMessage("user", "start"),
    {
      role: "assistant",
      content: [{ type: "tool-call", id: "t1", name: "bash", input: { cmd: "x" } }],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "t1", name: "bash", result: { type: "text", value: big } },
      ],
    },
  ];

  const baselineHarness = createHarness(validOptions({ config: trimConfig }));
  await baselineHarness.callContext({ messages });
  const baselineStep = {
    type: "session.step.ended",
    data: {
      sessionID: SESSION,
      tokens: { input: 2_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
  await dispatchEvent(baselineStep, baselineHarness.deps, baselineHarness.runtime);

  const liveHarness = createHarness(validOptions({ config: trimConfig }));
  await liveHarness.callContext({ messages });
  await drainStream(liveHarness, [
    { ...baselineStep, created: T0, durable: { aggregateID: SESSION, seq: 10, version: 1 } },
  ]);

  const baselineSession = sessionRuntime(baselineHarness.runtime, SESSION);
  const liveSession = sessionRuntime(liveHarness.runtime, SESSION);
  expect(liveSession.triggerState).toEqual(baselineSession.triggerState);
  expect(liveSession.estimator).toEqual(baselineSession.estimator);
  expect(liveSession.lastEstimate).toBe(baselineSession.lastEstimate);
  expect(liveSession.lastStepTokens).toEqual(baselineSession.lastStepTokens);
  expect(liveSession.lastCompactionFailure).toBe(baselineSession.lastCompactionFailure);
  expect(liveHarness.requestCompaction.mock.calls).toEqual(
    baselineHarness.requestCompaction.mock.calls,
  );

  const hydratedRuntime = createContextRuntime();
  await ensureSessionHydrated(liveHarness.stateDirectory, hydratedRuntime, SESSION);
  expect(sessionRuntime(hydratedRuntime, SESSION).triggerState.fired).toEqual(
    liveSession.triggerState.fired,
  );
});

test("normalizes 2.0.14 flat media parts (part.data) without tokenizing base64 and hashes data changes", async () => {
  const base64Data = "iVBORw0KGgoAAAANSUhEUgAA".repeat(4_000);
  const harness = createHarness(validOptions(null));
  const makeMessages = (suffix: string): TextMessage[] => [
    {
      role: "user",
      content: [{ type: "media", mediaType: "image/png", data: `${base64Data}${suffix}` }],
    },
  ];
  await harness.callContext({ system: [], messages: makeMessages("one") });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  await harness.callContext({ system: [], messages: makeMessages("two") });
  await drainStream(harness, [stepEnded(2, T0 + 100, null)]);

  await harness.callContext({ system: [], messages: makeMessages("two") });
  await drainStream(harness, [stepEnded(3, T0 + 200, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(3);
  // Media-only user turn is present in baseline positions and stays tiny.
  expect(receipts[0]?.prefixTotalTokensEst ?? 0).toBeGreaterThan(0);
  expect(receipts[0]?.prefixTotalTokensEst ?? 1_000_000).toBeLessThan(30);
  // Changing only flat `data` changes signature and breaks prefix continuity.
  expect(receipts[1]?.prefixTotalTokensEst ?? 0).toBeGreaterThan(0);
  expect(receipts[1]?.prefixCommonTokensEst).toBe(0);
  // Re-sending the identical image keeps full prefix continuity.
  expect(receipts[2]?.prefixCommonTokensEst).toBe(receipts[2]?.prefixTotalTokensEst);
  expect(receipts[2]?.prefixCommonTokensEst ?? 0).toBeGreaterThan(0);
});

test("keeps overflowing cache.ttl strings finite (5m host fallback) without dropping receipts", async () => {
  const hugeTtl = `${"1" + "0".repeat(305)}d`;
  const harness = createHarness(
    validOptions({
      catalog: [
        {
          id: "claude-sonnet-4",
          limit: { context: 100_000 },
          settings: { cache: { ttl: hugeTtl } },
        },
      ],
    }),
  );
  await harness.callContext(null);
  await drainStream(harness, [stepEnded(1, T0, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.cacheTtlMs).toBe(300_000);
});

test("matches bare catalog entry.id when outbound model.id carries provider prefix", async () => {
  const harness = createHarness(
    validOptions({
      catalog: [
        {
          id: "claude-sonnet-4",
          limit: { context: 100_000 },
          settings: { cache: { ttl: "15m" } },
        },
      ],
    }),
  );
  await harness.callContext({
    model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
  });
  await drainStream(harness, [stepEnded(1, T0, null)]);

  const receipts = await harness.readSteps();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.cacheTtlMs).toBe(15 * 60_000);
});
