import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type CacheBaselineMessage,
  cacheMessageFromParts,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import {
  appendReceipt,
  type CacheStepReceipt,
  isCacheStepReceipt,
  readReceipts,
} from "@jwitmann/vcc-brain-core/context/receipts";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { piStateRoots } from "../src/context-handler.ts";
import operatorPi from "../src/index.ts";
import { createPiSessionRuntime, ensurePiSessionHydrated } from "../src/session-runtime.ts";

const coreMocks = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: coreMocks.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: coreMocks.renderPreamble,
}));

type Handler = (...args: unknown[]) => unknown;

type TestContext = {
  readonly cwd: string;
  readonly hasUI: boolean;
  readonly abort: ReturnType<typeof vi.fn>;
  readonly compact: ReturnType<typeof vi.fn>;
  readonly model:
    | { readonly provider: string; readonly id: string; readonly api: string }
    | undefined;
  readonly sessionManager: {
    readonly getSessionId: () => string;
    readonly getSessionDir: () => string;
  };
  readonly getContextUsage: () => {
    readonly tokens: number | null;
    readonly contextWindow: number;
  };
  readonly isIdle: () => boolean;
  readonly hasPendingMessages: () => boolean;
  readonly ui: {
    readonly notify: ReturnType<typeof vi.fn>;
    readonly setStatus: ReturnType<typeof vi.fn>;
    readonly theme: { readonly fg: (color: string, text: string) => string };
  };
};

type Harness = {
  readonly projectDirectory: string;
  readonly sessionDirectory: string;
  readonly uiNotify: ReturnType<typeof vi.fn>;
  readonly uiSetStatus: ReturnType<typeof vi.fn>;
  readonly contextFor: (sessionId?: string, sessionDirOverride?: string) => TestContext;
  readonly runContext: (messages: readonly unknown[], context: TestContext) => Promise<unknown[]>;
  readonly runTwoPhaseContext: (
    messages: readonly unknown[],
    context: TestContext,
    betweenPhases: (() => Promise<void>) | undefined,
  ) => Promise<unknown[]>;
  readonly runMessageEnd: (
    message: Record<string, unknown>,
    context: TestContext,
  ) => Promise<unknown[]>;
  readonly runLifecycle: (eventName: string, context: TestContext) => Promise<void>;
  readonly writeConfig: (config: unknown) => Promise<void>;
  readonly readNonCacheStepReceipts: (sessionId?: string) => Promise<readonly unknown[]>;
  readonly readCacheSteps: (
    sessionId?: string,
    sessionDirOverride?: string,
  ) => Promise<readonly CacheStepReceipt[]>;
  readonly receiptLogText: (sessionId?: string, sessionDirOverride?: string) => Promise<string>;
};

const DEFAULT_SESSION_ID = "pi-live-session";
const T0 = 1_760_000_000_000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const CACHE_STEP_KEYS = [
  "at",
  "cacheRead",
  "cacheTtlMs",
  "cacheWrite",
  "costUsd",
  "endedAtMs",
  "harness",
  "input",
  "kind",
  "modelKey",
  "msSincePrevStep",
  "prefixCommonTokensEst",
  "prefixTotalTokensEst",
  "sameModel",
  "seq",
  "sessionId",
  "source",
  "systemChanged",
  "toolsChanged",
];

let tempBases: string[] = [];

beforeEach(() => {
  coreMocks.loadMemorySnapshot.mockReset();
  coreMocks.renderPreamble.mockReset();
  coreMocks.loadMemorySnapshot.mockResolvedValue({});
  coreMocks.renderPreamble.mockReturnValue({
    loaded: true,
    initialized: true,
    content: "preamble",
  });
  tempBases = [];
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const base of tempBases) {
    await rm(base, { recursive: true, force: true });
  }
  tempBases = [];
});

function usageOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    input: 120,
    output: 30,
    cacheRead: 40,
    cacheWrite: 0,
    totalTokens: 190,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.004 },
    ...overrides,
  };
}

function assistantMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text: "assistant reply" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: usageOf(),
    stopReason: "stop",
    timestamp: T0 + 5_000,
    ...overrides,
  };
}

function textMessage(role: string, text: string): Record<string, unknown> {
  return { role, content: [{ type: "text", text }], timestamp: T0 };
}

function toolResultMessage(
  toolCallId: string,
  content: unknown,
  toolName = "bash",
): Record<string, unknown> {
  return { role: "toolResult", toolCallId, toolName, content, timestamp: T0 };
}

async function setupHarness(
  config: unknown = { contextManagement: { enabled: true } },
): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "pi-cache-step-test-"));
  tempBases.push(base);
  const homeDirectory = join(base, "home");
  const projectDirectory = join(base, "project");
  const sessionDirectory = join(base, "session");
  await mkdir(homeDirectory, { recursive: true });
  await mkdir(join(projectDirectory, ".vcc-brain"), { recursive: true });
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(projectDirectory, ".vcc-brain", "config.json"), JSON.stringify(config));
  vi.stubEnv("HOME", homeDirectory);

  const handlers = new Map<string, Handler[]>();
  const uiNotify = vi.fn();
  const uiSetStatus = vi.fn();
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
    sendUserMessage: vi.fn(),
    getActiveTools: () => [],
    setActiveTools: vi.fn(),
    getAllTools: () => [],
    getCommands: () => [],
  };
  await operatorPi(pi as unknown as ExtensionAPI);

  const makeContext = (
    sessionId: string = DEFAULT_SESSION_ID,
    sessionDirOverride?: string,
  ): TestContext => ({
    cwd: projectDirectory,
    hasUI: false,
    abort: vi.fn(),
    compact: vi.fn(),
    model: { provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages" },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => sessionDirOverride ?? sessionDirectory,
    },
    getContextUsage: () => ({ tokens: 100, contextWindow: 200_000 }),
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {
      notify: uiNotify,
      setStatus: uiSetStatus,
      theme: { fg: (_color: string, text: string) => text },
    },
  });

  const runContext = async (
    messages: readonly unknown[],
    context: TestContext,
  ): Promise<unknown[]> => {
    // Single-phase `emitContext` (`0.85.x`): full `currentMessages` passed to each
    // `context` handler in order, last returned `messages` wins.
    let current = structuredClone(messages) as unknown[];
    for (const handler of handlers.get("context") ?? []) {
      const result = await handler({ type: "context", messages: current }, context);
      if (isRecord(result) && Array.isArray(result.messages)) {
        current = result.messages;
      }
    }
    return current;
  };

  const runMessageEnd = async (
    message: Record<string, unknown>,
    context: TestContext,
  ): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of handlers.get("message_end") ?? []) {
      results.push(await handler({ type: "message_end", message }, context));
    }
    return results;
  };

  // Mirrors two-phase `emitContext` in Pi 1.10+ (`pi-coding-agent` `runner.js`):
  // `context` handlers get non-system `visibleMessages`, `restoreSystemMessages`
  // reattaches one replayed leading system `head` when the conversation changed,
  // then `context_with_system` handlers get full `currentMessages` and keep it
  // when they return `undefined` (no `{ messages }`).
  const runTwoPhaseContext = async (
    messages: readonly unknown[],
    context: TestContext,
    betweenPhases: (() => Promise<void>) | undefined,
  ): Promise<unknown[]> => {
    let current = structuredClone(messages) as unknown[];
    for (const handler of handlers.get("context") ?? []) {
      const visible = current.filter(item => !isRecord(item) || item.role !== "system");
      const visibleSnapshot = [...visible];
      const result = await handler({ type: "context", messages: visible }, context);
      const returned =
        isRecord(result) && Array.isArray(result.messages) ? result.messages : visible;
      const unchanged =
        returned.length === visibleSnapshot.length
        && returned.every((item, index) => item === visibleSnapshot[index]);
      if (!unchanged) {
        // Mirrors `pi-ai` `getCurrentSystemMessage` (`dist/utils/transcript.js`).
        const systemRecords = current.filter(
          (item): item is Record<string, unknown> => isRecord(item) && item.role === "system",
        );
        const tools = new Map<string, unknown>();
        const sections = new Map<string, unknown>();
        const texts: string[] = [];
        let timestamp: unknown;
        for (const systemMessage of systemRecords) {
          timestamp ??= systemMessage.timestamp;
          const blockTexts: string[] = [];
          if (typeof systemMessage.content === "string") {
            blockTexts.push(systemMessage.content);
          } else if (Array.isArray(systemMessage.content)) {
            for (const block of systemMessage.content) {
              if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
                blockTexts.push(block.text);
              }
            }
          }
          const text = blockTexts.join("\n");
          if (text.length > 0) texts.push(text);
          if (isRecord(systemMessage.sections)) {
            for (const [name, value] of Object.entries(systemMessage.sections)) {
              if (value === null) sections.delete(name);
              else sections.set(name, value);
            }
          }
          if (Array.isArray(systemMessage.toolsRemoved)) {
            for (const removed of systemMessage.toolsRemoved) {
              if (isRecord(removed) && typeof removed.name === "string") {
                tools.delete(removed.name);
              }
            }
          }
          if (Array.isArray(systemMessage.toolsAdded)) {
            for (const added of systemMessage.toolsAdded) {
              if (isRecord(added) && typeof added.name === "string") {
                tools.set(added.name, added);
              }
            }
          }
        }
        const head: Record<string, unknown> | undefined =
          timestamp === undefined && tools.size === 0
            ? undefined
            : {
                role: "system",
                content: texts.join("\n\n"),
                ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
                ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
                timestamp: timestamp ?? 0,
              };
        current = head !== undefined ? [head, ...returned] : returned;
      }
    }
    if (betweenPhases !== undefined) await betweenPhases();
    const referenceBefore = current;
    for (const handler of handlers.get("context_with_system") ?? []) {
      const result = await handler({ type: "context_with_system", messages: current }, context);
      // Pure observer must never return `{ messages }`; simulate host assignment so
      // reference check below fails if a handler ever returned a replacement array.
      expect(result).toBeUndefined();
      current = isRecord(result) && Array.isArray(result.messages) ? result.messages : current;
    }
    expect(current).toBe(referenceBefore);
    return current;
  };

  const readCacheSteps = async (
    sessionId = DEFAULT_SESSION_ID,
    sessionDirOverride?: string,
  ): Promise<readonly CacheStepReceipt[]> => {
    const sessionDir = sessionDirOverride ?? sessionDirectory;
    const read = await readReceipts(piStateRoots(sessionDir).receiptRoot, sessionId);
    if (!read.ok) throw new Error("readReceipts failed");
    return read.value.filter((entry): entry is CacheStepReceipt => entry.kind === "cache-step");
  };

  return {
    projectDirectory,
    sessionDirectory,
    uiNotify,
    uiSetStatus,
    contextFor: makeContext,
    runContext,
    runTwoPhaseContext,
    runMessageEnd,
    runLifecycle: async (eventName: string, context: TestContext) => {
      for (const handler of handlers.get(eventName) ?? []) {
        await handler({ type: eventName }, context);
      }
    },
    writeConfig: async (nextConfig: unknown) => {
      await writeFile(
        join(projectDirectory, ".vcc-brain", "config.json"),
        JSON.stringify(nextConfig),
      );
    },
    readNonCacheStepReceipts: async (sessionId = DEFAULT_SESSION_ID) => {
      const read = await readReceipts(piStateRoots(sessionDirectory).receiptRoot, sessionId);
      if (!read.ok) throw new Error("readReceipts failed");
      return read.value.filter(entry => entry.kind !== "cache-step");
    },
    readCacheSteps: readCacheSteps,
    receiptLogText: async (sessionId = DEFAULT_SESSION_ID, sessionDirOverride?: string) =>
      readFile(
        join(piStateRoots(sessionDirOverride ?? sessionDirectory).receiptRoot, `${sessionId}.log`),
        "utf8",
      ),
  };
}

function textTokens(role: string, text: string): CacheBaselineMessage {
  return cacheMessageFromParts(role, [{ type: "text", text }]);
}

function systemTokens(
  text: string,
  state: {
    readonly sections?: Record<string, unknown> | null;
    readonly toolsAdded?: unknown[] | null;
    readonly toolsRemoved?: unknown[] | null;
  },
): CacheBaselineMessage {
  return cacheMessageFromParts("system", [
    { type: "text", text },
    {
      type: "system-state",
      sections: state.sections ?? null,
      toolsAdded: state.toolsAdded ?? null,
      toolsRemoved: state.toolsRemoved ?? null,
    },
  ]);
}

function sumBaselineTokens(messages: readonly CacheBaselineMessage[]): number {
  return messages.reduce((total, message) => total + message.tokens, 0);
}

describe("Pi live cache-step telemetry", () => {
  test("emits a 19-key `source: live` `harness: pi` receipt into the session receipt root", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const input = [
      { role: "system", content: "system prompt", timestamp: T0 },
      textMessage("user", "hello world"),
    ];
    const outgoing = await host.runContext(input, context);
    // Brain prepends its synthetic user preamble message; trim below threshold is inert.
    expect(outgoing).toHaveLength(3);
    expect(outgoing[0]).toMatchObject({ role: "user" });

    const results = await host.runMessageEnd(assistantMessage(), context);
    // Observer-only: every `message_end` handler returns `undefined` so Pi never rewrites it.
    expect(results).toEqual([undefined]);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0];
    expect(receipt).toBeDefined();
    if (receipt === undefined) return;
    expect(isCacheStepReceipt(receipt)).toBe(true);
    expect(Object.keys(receipt).sort()).toEqual(CACHE_STEP_KEYS);
    expect(receipt).toMatchObject({
      kind: "cache-step",
      harness: "pi",
      source: "live",
      sessionId: DEFAULT_SESSION_ID,
      seq: null,
      endedAtMs: T0 + 5_000,
      at: new Date(T0 + 5_000).toISOString(),
      modelKey: "anthropic/claude-sonnet-4-5",
      input: 120,
      cacheRead: 40,
      cacheWrite: 0,
      costUsd: 0.004,
      cacheTtlMs: null,
      sameModel: false,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
      msSincePrevStep: null,
    });

    const expectedTotal = sumBaselineTokens([
      textTokens("user", "preamble"),
      systemTokens("system prompt", {}),
      textTokens("user", "hello world"),
    ]);
    expect(receipt.prefixTotalTokensEst).toBe(expectedTotal);
    expect(host.uiNotify).not.toHaveBeenCalled();
    expect(host.uiSetStatus).not.toHaveBeenCalled();
  });

  test("uses message.timestamp as endedAtMs (harvester parity, not durationMs-adjusted end)", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "u")], context);
    await host.runMessageEnd(
      assistantMessage({ timestamp: T0 + 1_234, durationMs: 9_876 }),
      context,
    );

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.endedAtMs).toBe(T0 + 1_234);
    expect(receipts[0]?.at).toBe(new Date(T0 + 1_234).toISOString());
  });

  test("compares consecutive steps and measures msSincePrevStep between recorded timestamps", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    const baseInput = [
      { role: "system", content: "sys prompt", timestamp: T0 },
      textMessage("user", "first prompt"),
    ];
    await host.runContext(baseInput, context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);

    const assistantReply = textMessage("assistant", "first answer");
    await host.runContext(
      [
        { role: "system", content: "sys prompt", timestamp: T0 },
        textMessage("user", "first prompt"),
        assistantReply,
        textMessage("user", "follow up"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 4_500 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    const step1 = receipts[0];
    const step2 = receipts[1];
    expect(step1?.msSincePrevStep).toBeNull();
    expect(step2?.msSincePrevStep).toBe(3_500);
    expect(step2?.sameModel).toBe(true);
    expect(step2?.systemChanged).toBe(false);
    expect(step2?.toolsChanged).toBe(false);
    expect(step2?.prefixCommonTokensEst).toBe(step1?.prefixTotalTokensEst);
    expect(step2?.prefixCommonTokensEst).toBeLessThan(step2?.prefixTotalTokensEst ?? 0);
    expect(step2?.prefixTotalTokensEst).toBeGreaterThan(step1?.prefixTotalTokensEst ?? 0);
  });

  test("detects system-section edits and tool loadout replay deltas (toolsAdded/toolsRemoved)", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const toolA = { name: "alpha", description: "Tool A", parameters: { type: "object" } };
    const toolB = { name: "beta", description: "Tool B", parameters: { type: "object" } };

    // Step 1: system declares alpha + beta.
    await host.runContext(
      [
        {
          role: "system",
          content: "prompt",
          toolsAdded: [toolA, toolB],
          timestamp: T0,
        },
        textMessage("user", "task"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);

    // Step 2: a later system message removes `beta` by name, so `toolsChanged` becomes true.
    await host.runContext(
      [
        {
          role: "system",
          content: "prompt",
          toolsAdded: [toolA, toolB],
          timestamp: T0,
        },
        textMessage("user", "task"),
        textMessage("assistant", "ok"),
        {
          role: "system",
          content: "",
          toolsRemoved: [{ name: "beta" }],
          timestamp: T0 + 500,
        },
        textMessage("user", "next"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);

    // Step 3: section text changes (`systemChanged` true) while net tool loadout stays `{ alpha }`.
    await host.runContext(
      [
        {
          role: "system",
          content: "prompt",
          sections: { hint: "first hint" },
          toolsAdded: [toolA],
          timestamp: T0,
        },
        textMessage("user", "task"),
        textMessage("assistant", "ok"),
        textMessage("assistant", "second"),
        textMessage("user", "next"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 3_000 }), context);

    const reorderedToolA = { parameters: { type: "object" }, description: "Tool A", name: "alpha" };
    await host.runContext(
      [
        {
          role: "system",
          content: "prompt",
          sections: { hint: "first hint" },
          toolsAdded: [reorderedToolA],
          timestamp: T0,
        },
        textMessage("user", "task"),
        textMessage("assistant", "ok"),
        textMessage("assistant", "second"),
        textMessage("user", "next"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 4_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(4);
    expect(receipts[1]?.toolsChanged).toBe(true);
    expect(receipts[1]?.sameModel).toBe(true);
    // Steps 2 and 3 replay to the same net `{ alpha }` loadout despite different placement.
    expect(receipts[2]?.toolsChanged).toBe(false);
    expect(receipts[3]?.toolsChanged).toBe(false);
    // `toolsAdded` object key order does not change `toolsSignature`, but `sections` unchanged
    // and `system` text unchanged -> `systemChanged` stays false too.
    expect(receipts[3]?.systemChanged).toBe(false);
    expect(receipts[2]?.systemChanged).toBe(true);
  });

  test("preserves null vs 0 on cacheRead/cacheWrite/costUsd and nulls cacheTtlMs/seq", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "u")], context);
    await host.runMessageEnd(
      assistantMessage({
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }),
      context,
    );

    await host.runContext([textMessage("user", "u2")], context);
    await host.runMessageEnd(
      assistantMessage({
        usage: {
          input: 50,
          output: 5,
          cacheRead: Number.NaN,
          cacheWrite: -2,
          totalTokens: 55,
          cost: { total: -1 },
        },
      }),
      context,
    );

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ input: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
    expect(receipts[1]).toMatchObject({
      input: 50,
      cacheRead: null,
      cacheWrite: null,
      costUsd: null,
      seq: null,
      cacheTtlMs: null,
    });
  });

  test("prefers assistant message provider/model for modelKey with outbound context.model fallback", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "u")], context);
    await host.runMessageEnd(
      assistantMessage({ provider: "openrouter", model: "actual-model-1" }),
      context,
    );
    await host.runContext([textMessage("user", "u2")], context);
    await host.runMessageEnd(assistantMessage({ provider: "", model: "ignored" }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts[0]?.modelKey).toBe("openrouter/actual-model-1");
    // Empty provider on message falls back to captured `context.model` `modelKey`.
    expect(receipts[1]?.modelKey).toBe("anthropic/claude-sonnet-4-5");
    expect(receipts[1]?.sameModel).toBe(false);
  });

  test("skips error/aborted stop reasons and invalid usage or timestamps without advancing last baseline", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const baseMessages = [textMessage("user", "first")];

    const cases: readonly Record<string, unknown>[] = [
      assistantMessage({ stopReason: "error", timestamp: T0 + 100 }),
      assistantMessage({ stopReason: "aborted", timestamp: T0 + 200 }),
      assistantMessage({ stopReason: undefined, timestamp: T0 + 300 }),
      assistantMessage({ usage: usageOf({ input: -1 }), timestamp: T0 + 400 }),
      assistantMessage({ usage: usageOf({ input: Number.NaN }), timestamp: T0 + 500 }),
      assistantMessage({
        usage: usageOf({ input: Number.POSITIVE_INFINITY }),
        timestamp: T0 + 600,
      }),
      assistantMessage({ usage: undefined, timestamp: T0 + 700 }),
      assistantMessage({ timestamp: Number.NaN }),
      assistantMessage({ timestamp: Number.POSITIVE_INFINITY }),
      assistantMessage({ timestamp: MAX_EPOCH_MS + 1 }),
    ];

    // Valid step 1 first so skipped steps must leave its baseline and timestamp untouched.
    await host.runContext(baseMessages, context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);

    for (const skipped of cases) {
      await host.runContext(baseMessages, context);
      const results = await host.runMessageEnd(skipped, context);
      expect(results).toEqual([undefined]);
      // Consume-once: skipped assistant `message_end` consumed pending, so a second
      // assistant message without an intervening `context` capture must NOT emit.
      await host.runMessageEnd(assistantMessage({ timestamp: T0 + 9_000 }), context);
      expect(await host.readCacheSteps()).toHaveLength(1);
    }

    // Next valid step compares against recorded step 1 (not skipped steps) and
    // measures `msSincePrevStep` from step 1's recorded `endedAtMs`.
    await host.runContext(baseMessages, context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 10_000 }), context);
    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[1]?.msSincePrevStep).toBe(9_000);
    expect(receipts[1]?.prefixCommonTokensEst).toBe(receipts[1]?.prefixTotalTokensEst);
    expect(receipts[1]?.sameModel).toBe(true);
  });

  test("allows `length` and `toolUse` stop reasons like the offline harvester", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    for (const [index, stopReason] of ["length", "toolUse"].entries()) {
      await host.runContext([textMessage("user", `turn ${index}`)], context);
      await host.runMessageEnd(
        assistantMessage({ stopReason, timestamp: T0 + 100 * (index + 1) }),
        context,
      );
    }
    expect(await host.readCacheSteps()).toHaveLength(2);
  });

  test("never consumes pending on non-assistant message_end events", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "u")], context);

    await host.runMessageEnd(textMessage("user", "user message_end"), context);
    await host.runMessageEnd(
      toolResultMessage("c1", [{ type: "text", text: "tool output" }]),
      context,
    );
    await host.runMessageEnd(
      { role: "custom", customType: "note", content: "custom", timestamp: T0 },
      context,
    );
    expect(await host.readCacheSteps()).toHaveLength(0);

    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(1);
  });

  test("new context capture overwrites prior pending baseline before pairing", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    const firstOutgoing = await host.runContext(
      [textMessage("user", "short first request")],
      context,
    );
    expect(firstOutgoing).toHaveLength(2);
    const secondMessages = [
      textMessage("user", "short first request"),
      textMessage("assistant", "first response"),
      textMessage("user", "second request has more tokens here"),
    ];
    const secondOutgoing = await host.runContext(secondMessages, context);
    expect(secondOutgoing.length).toBeGreaterThan(firstOutgoing.length);

    // No `message_end` happened for attempt 1; step 2 pairs with the second
    // outbound baseline.
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 5_000 }), context);
    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(
      sumBaselineTokens([
        textTokens("user", "preamble"),
        textTokens("user", "short first request"),
        textTokens("assistant", "first response"),
        textTokens("user", "second request has more tokens here"),
      ]),
    );
  });

  test("clears pending on session_shutdown so an old session never inherits baseline or pending", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runContext([textMessage("user", "pre shutdown")], context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);
    expect(await host.readCacheSteps()).toHaveLength(1);

    // Capture pending then shut down before message_end -> pending dropped.
    await host.runContext([textMessage("user", "pending before shutdown")], context);
    await host.runLifecycle("session_shutdown", context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);
    expect(await host.readCacheSteps()).toHaveLength(1);

    // Same session id restarted after shutdown: next receipt is first-step baseline state.
    const restarted = host.contextFor(DEFAULT_SESSION_ID);
    await host.runContext([textMessage("user", "after restart")], restarted);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 5_000 }), restarted);
    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[1]).toMatchObject({
      msSincePrevStep: null,
      sameModel: false,
      prefixCommonTokensEst: 0,
    });
  });

  test("drops epoch-stale async work when session_shutdown lands during config or receipt IO", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runContext([textMessage("user", "in flight")], context);
    const pendingMessageEnd = host.runMessageEnd(assistantMessage(), context);
    // `session_shutdown` bumps `runtime.epoch` and clears session state synchronously
    // while `message_end` is still awaiting config load.
    await host.runLifecycle("session_shutdown", context);
    await pendingMessageEnd;

    expect(await host.readCacheSteps()).toHaveLength(0);
    expect(host.uiNotify).not.toHaveBeenCalled();
  });

  test("contextManagement disabled (including refresh-only config) never captures or emits", async () => {
    const host = await setupHarness({
      contextManagement: { enabled: false },
      preambleRefresh: { enabled: true },
      brainUpdates: { enabled: true },
    });
    const context = host.contextFor();

    const outgoing = await host.runContext([textMessage("user", "u")], context);
    expect(outgoing).toHaveLength(2); // Preamble prepend still runs (memoryContext default on).
    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(0);
  });

  test("mid-session config flip to disabled suppresses emission and leaves no pending behind", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runContext([textMessage("user", "captured enabled")], context);
    await host.writeConfig({ contextManagement: { enabled: false } });
    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(0);

    // Re-enable: prior pending was already consumed, so nothing emits without
    // a fresh `context` capture.
    await host.writeConfig({ contextManagement: { enabled: true } });
    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(0);
  });

  test("broken project config JSON never throws into context or message_end and emits no cache-step", async () => {
    const host = await setupHarness();
    await writeFile(join(host.projectDirectory, ".vcc-brain", "config.json"), "{ not valid json");
    const context = host.contextFor();

    const outgoing = await host.runContext([textMessage("user", "u")], context);
    expect(outgoing).toHaveLength(2);
    await expect(host.runMessageEnd(assistantMessage(), context)).resolves.toEqual([undefined]);
    expect(await host.readCacheSteps()).toHaveLength(0);
    expect(host.uiNotify).not.toHaveBeenCalled();
    expect(host.uiSetStatus).not.toHaveBeenCalled();
  });

  test("Brain unavailable never emits cache-step and never emits extra refusal receipts", async () => {
    coreMocks.renderPreamble.mockReturnValue({
      loaded: false,
      initialized: false,
      content: "canonical diagnostic",
    });
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runContext([textMessage("user", "u1")], context);
    await host.runMessageEnd(assistantMessage(), context);
    await host.runContext([textMessage("user", "u2")], context);
    await host.runMessageEnd(assistantMessage(), context);

    expect(await host.readCacheSteps()).toHaveLength(0);
    // `context` trim gate may have recorded at most ONE refusal; `message_end` must add zero more.
    const allRead = await readReceipts(
      piStateRoots(host.sessionDirectory).receiptRoot,
      DEFAULT_SESSION_ID,
    );
    if (!allRead.ok) throw new Error("readReceipts failed");
    const refusals = allRead.value.filter(entry => entry.kind === "refusal");
    expect(refusals.length).toBeLessThanOrEqual(1);
    expect(host.uiNotify).not.toHaveBeenCalled();
  });

  test("never captures when context pass goes stale across shutdown mid-render", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "warm pass")], context);

    // Policy-flip eviction forces pass 2 to re-render via `loadMemorySnapshot`.
    await writeFile(
      join(host.projectDirectory, ".vcc-brain", "config.json"),
      JSON.stringify({
        contextManagement: { enabled: true },
        redact: { preset: "strict" },
      }),
    );
    const gate = Promise.withResolvers<object>();
    coreMocks.loadMemorySnapshot.mockReturnValueOnce(gate.promise);

    const inFlight = host.runContext([textMessage("user", "stale pass")], context);
    await host.runLifecycle("session_shutdown", context);
    gate.resolve({});

    const staleOut = await inFlight;
    // Stale `!isCurrent()` branch returns incoming `event.messages` untouched
    // (no preamble prepend).
    expect(staleOut).toHaveLength(1);
    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(0);
  });

  test("never captures on fatal context render failure (abort branch) and leaves no pending", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "warm pass")], context);

    await writeFile(
      join(host.projectDirectory, ".vcc-brain", "config.json"),
      JSON.stringify({
        contextManagement: { enabled: true },
        redact: { preset: "strict" },
      }),
    );
    coreMocks.loadMemorySnapshot.mockRejectedValueOnce(new Error("simulated brain IO failure"));

    const failedOut = await host.runContext([textMessage("user", "fatal pass")], context);
    expect(context.abort).toHaveBeenCalledTimes(1);
    expect(failedOut).toHaveLength(1);
    await host.runMessageEnd(assistantMessage(), context);
    expect(await host.readCacheSteps()).toHaveLength(0);
  });

  test("write failure (receipt path is a directory) is silent, throws nothing, and leaves baseline unadvanced", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const receiptRoot = piStateRoots(host.sessionDirectory).receiptRoot;
    const logPath = join(receiptRoot, `${DEFAULT_SESSION_ID}.log`);
    // `EISDIR` on `appendFile` makes `appendReceipt` return `{ ok: false }`.
    await mkdir(logPath, { recursive: true });

    await host.runContext([textMessage("user", "blocked write step")], context);
    await expect(
      host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context),
    ).resolves.toEqual([undefined]);
    expect(host.uiNotify).not.toHaveBeenCalled();
    expect(host.uiSetStatus).not.toHaveBeenCalled();

    // Unblock the log path; the next valid step still reports first-recorded-step comparison
    // because the failed step's baseline was never recorded into `lastBaseline`.
    await rm(logPath, { recursive: true, force: true });
    await host.runContext([textMessage("user", "unblocked step")], context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 50_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      msSincePrevStep: null,
      sameModel: false,
      prefixCommonTokensEst: 0,
      endedAtMs: T0 + 50_000,
    });
  });

  test("isolates baselines and log files across interleaved sessions", async () => {
    const host = await setupHarness();
    const secondBase = await mkdtemp(join(tmpdir(), "pi-cache-step-test-b-"));
    tempBases.push(secondBase);
    const secondSessionDirectory = join(secondBase, "session-b");
    await mkdir(secondSessionDirectory, { recursive: true });

    const contextA = host.contextFor("session-a", host.sessionDirectory);
    const contextB = host.contextFor("session-b", secondSessionDirectory);

    await host.runContext([textMessage("user", "alpha prompt")], contextA);
    await host.runContext(
      [textMessage("user", "beta prompt"), textMessage("assistant", "prior b reply")],
      contextB,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), contextB);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 9_000 }), contextA);

    const receiptsA = await host.readCacheSteps("session-a", host.sessionDirectory);
    const receiptsB = await host.readCacheSteps("session-b", secondSessionDirectory);
    expect(receiptsA).toHaveLength(1);
    expect(receiptsB).toHaveLength(1);
    expect(receiptsA[0]).toMatchObject({ sessionId: "session-a", msSincePrevStep: null });
    expect(receiptsB[0]).toMatchObject({ sessionId: "session-b", msSincePrevStep: null });
    // Privacy: conversation text never enters the receipt log.
    expect(await host.receiptLogText("session-a", host.sessionDirectory)).not.toContain(
      "alpha prompt",
    );
  });

  test("handles toolResult, bashExecution, custom, summaries, thinking, toolCall, and image blocks without leaking raw text or base64", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const secretOutput = "SUPER_SECRET_TOOL_OUTPUT_MARKER";
    const base64Data = "c2Vuc2l0aXZlLWltYWdlLWJ5dGVzLXNlY3JldA==";

    const sessionMessages = [
      { role: "system", content: "", sections: { env: "pi" }, timestamp: T0 },
      textMessage("user", "initial question"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private chain", thinkingSignature: "opaque-sig" },
          { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
          { type: "image", data: base64Data, mimeType: "image/png" },
        ],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        api: "anthropic-messages",
        timestamp: T0 + 1,
      },
      toolResultMessage("tc-1", [
        { type: "text", text: secretOutput },
        { type: "text", text: "second line" },
      ]),
      { role: "bashExecution", command: "echo hi", output: "hi", exitCode: 0, timestamp: T0 + 2 },
      {
        role: "bashExecution",
        command: "hidden-bash-marker",
        output: "omitted-bash-output",
        excludeFromContext: true,
        timestamp: T0 + 3,
      },
      { role: "custom", content: "custom text", timestamp: T0 + 4 },
      { role: "branchSummary", summary: "branch recap", timestamp: T0 + 5 },
      { role: "compactionSummary", summary: "compaction recap", timestamp: T0 + 6 },
      { role: "bashExecution", command: "cmd", cancelled: true, output: "", timestamp: T0 + 7 },
    ];

    const firstOutgoing = await host.runContext(sessionMessages, context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 10_000 }), context);

    // Step 2 appends only an `excludeFromContext: true` bash message and an
    // unknown-role message, neither of which enters `convertToLlm` baselines.
    const secondOutgoing = await host.runContext(
      [
        ...sessionMessages,
        {
          role: "bashExecution",
          command: "also-hidden-marker",
          output: "also-hidden",
          excludeFromContext: true,
          timestamp: T0 + 8,
        },
        { role: "nonLlmInternalRecord", data: 123, timestamp: T0 + 9 },
      ],
      context,
    );
    // Both outgoings map to identical baselines (Brain preamble is identical too).
    expect(secondOutgoing.length - firstOutgoing.length).toBe(2);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 20_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    // Excluded-only additions contribute zero baselines: `prefixCommonTokensEst`
    // equals `prefixTotalTokensEst` of step 2.
    expect(receipts[1]?.prefixCommonTokensEst).toBe(receipts[1]?.prefixTotalTokensEst);
    expect(receipts[1]?.prefixTotalTokensEst).toBe(receipts[0]?.prefixTotalTokensEst);

    const rawLog = await host.receiptLogText();
    expect(rawLog).not.toContain(secretOutput);
    expect(rawLog).not.toContain(base64Data);
    expect(rawLog).not.toContain("private chain");
    expect(rawLog).not.toContain("opaque-sig");
    expect(rawLog).not.toContain("hidden-bash-marker");
  });

  test("adding a system section changes systemChanged while keeping toolsChanged false", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const toolA = { name: "alpha", description: "A", parameters: { type: "object" } };

    await host.runContext(
      [
        { role: "system", content: "sys", toolsAdded: [toolA], timestamp: T0 },
        textMessage("user", "u"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);

    // Section text adds system tokens; unchanged `toolsAdded` keeps `toolsChanged` false.
    await host.runContext(
      [
        {
          role: "system",
          content: "sys",
          sections: { extra: "new section text" },
          toolsAdded: [toolA],
          timestamp: T0,
        },
        textMessage("user", "u"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[1]?.systemChanged).toBe(true);
    expect(receipts[1]?.toolsChanged).toBe(false);
    // New section text adds positive local tokens to `prefixTotalTokensEst`.
    expect(receipts[1]?.prefixTotalTokensEst).toBeGreaterThan(
      receipts[0]?.prefixTotalTokensEst ?? 0,
    );
  });

  test("ensurePiSessionHydrated ignores cache-step receipts when seeding trigger state", async () => {
    const host = await setupHarness();
    const receiptRoot = piStateRoots(host.sessionDirectory).receiptRoot;
    const baseRoot = piStateRoots(host.sessionDirectory).base;

    await appendReceipt(receiptRoot, DEFAULT_SESSION_ID, {
      kind: "cache-step",
      harness: "pi",
      source: "live",
      sessionId: DEFAULT_SESSION_ID,
      seq: null,
      at: new Date(T0).toISOString(),
      endedAtMs: T0,
      modelKey: "anthropic/claude-sonnet-4-5",
      input: 10,
      cacheRead: null,
      cacheWrite: null,
      costUsd: null,
      sameModel: false,
      systemChanged: false,
      toolsChanged: false,
      prefixCommonTokensEst: 0,
      prefixTotalTokensEst: 0,
      msSincePrevStep: null,
      cacheTtlMs: null,
    });
    await appendReceipt(receiptRoot, DEFAULT_SESSION_ID, {
      kind: "trim",
      trigger: "ratio",
      at: new Date(T0).toISOString(),
      tokens: 123_456,
      removed: 500,
      omissions: 2,
    });

    const runtime = createPiSessionRuntime();
    await ensurePiSessionHydrated(runtime, receiptRoot, baseRoot, DEFAULT_SESSION_ID);
    expect(runtime.triggerState.get(DEFAULT_SESSION_ID)?.fired).toEqual({ ratio: 123_456 });
  });

  test("privacy and schema invariants hold even for hostile tool names (e.g. __proto__) in toolsAdded", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext(
      [
        {
          role: "system",
          content: "sys",
          toolsAdded: [{ name: "__proto__", description: "weird", parameters: {} }],
          timestamp: T0,
        },
        textMessage("user", "u"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage(), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(isCacheStepReceipt(receipts[0])).toBe(true);
    expect(receipts[0]?.toolsChanged).toBe(false);
    expect(receipts[0]?.prefixTotalTokensEst).toBeGreaterThan(0);
  });

  test("two-phase host (`1.10+`): `context_with_system` captures leading system prompt and tool loadout", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const toolA = { name: "alpha", description: "Tool A", parameters: { type: "object" } };
    const toolB = { name: "beta", description: "Tool B", parameters: { type: "object" } };

    const firstOutgoing = await host.runTwoPhaseContext(
      [
        {
          role: "system",
          content: "system prompt tokens",
          toolsAdded: [toolA, toolB],
          timestamp: T0,
        },
        textMessage("user", "hello"),
      ],
      context,
      undefined,
    );
    // Replayed system head sits at index 0 and Brain's user preamble right after it.
    expect(firstOutgoing[0]).toMatchObject({ role: "system" });
    expect(firstOutgoing[1]).toMatchObject({ role: "user" });

    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);
    const firstReceipts = await host.readCacheSteps();
    expect(firstReceipts).toHaveLength(1);
    expect(firstReceipts[0]?.prefixTotalTokensEst).toBe(
      sumBaselineTokens([
        systemTokens("system prompt tokens", { toolsAdded: [toolA, toolB] }),
        textTokens("user", "preamble"),
        textTokens("user", "hello"),
      ]),
    );

    // Step 2 drops `toolB`: `toolsChanged` must become true from the full
    // `context_with_system` transcript (never from non-system `visibleMessages`).
    await host.runTwoPhaseContext(
      [
        {
          role: "system",
          content: "system prompt tokens",
          toolsAdded: [toolA],
          timestamp: T0,
        },
        textMessage("user", "hello"),
        textMessage("assistant", "answer"),
        textMessage("user", "second"),
      ],
      context,
      undefined,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);
    const secondReceipts = await host.readCacheSteps();
    expect(secondReceipts).toHaveLength(2);
    expect(secondReceipts[1]?.toolsChanged).toBe(true);
  });

  test("two-phase host (`1.10+`): `context` capture defers to `context_with_system` with no intermediate pending", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    // First two-phase pass sets the capability latch via `context_with_system`.
    await host.runTwoPhaseContext(
      [{ role: "system", content: "sys", timestamp: T0 }, textMessage("user", "u1")],
      context,
      undefined,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);
    expect(await host.readCacheSteps()).toHaveLength(1);

    // Between `context` and `context_with_system` phases pending must be empty
    // (no `context`-exit baseline left behind to be paired or double-tokenized).
    const secondOutgoing = await host.runTwoPhaseContext(
      [
        { role: "system", content: "sys", timestamp: T0 },
        textMessage("user", "u1"),
        textMessage("assistant", "a1"),
        textMessage("user", "u2"),
      ],
      context,
      async () => {
        await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_500 }), context);
        expect(await host.readCacheSteps()).toHaveLength(1);
      },
    );
    expect(secondOutgoing[0]).toMatchObject({ role: "system" });

    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 3_000 }), context);
    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[1]?.msSincePrevStep).toBe(2_000);
    expect(receipts[1]?.sameModel).toBe(true);
  });

  test("single-phase `0.85.x` fallback without system messages reports unknown `toolsChanged` (`null`), never false `false`", async () => {
    // `0.85.1` keeps system prompt in `agent.state.systemPrompt` and tools in
    // `agent.state.tools` outside `context.messages` (`convertToLlm` on `0.85.1`
    // has no `system` case) — `context` fallback must not claim known empty tools.
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runContext([textMessage("user", "u1")], context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);
    await host.runContext([textMessage("user", "u1"), textMessage("user", "u2")], context);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);
    await host.runContext(
      [textMessage("user", "u1"), textMessage("user", "u2"), textMessage("user", "u3")],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 3_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(3);
    // First recorded step default is `false` per Core `compareCacheBaselines`; subsequent
    // steps with unobserved tool state are `null` (unknown), never a false `false`.
    expect(receipts[0]?.toolsChanged).toBe(false);
    expect(receipts[1]?.toolsChanged).toBeNull();
    expect(receipts[2]?.toolsChanged).toBeNull();
  });

  test("two-phase host with no system prompt or tools hashes known empty tool loadout (boolean `toolsChanged`)", async () => {
    const host = await setupHarness();
    const context = host.contextFor();

    await host.runTwoPhaseContext([textMessage("user", "u1")], context, undefined);
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);
    await host.runTwoPhaseContext(
      [textMessage("user", "u1"), textMessage("user", "u2")],
      context,
      undefined,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]?.toolsChanged).toBe(false);
    expect(receipts[1]?.toolsChanged).toBe(false);
  });

  test("two-turn middle cut preserves exact unchanged prefix token sum and drops cleanly on earlier edit", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    const systemEntry = { role: "system", content: "system base", timestamp: T0 };
    const userZero = textMessage("user", "stable leading user prompt");

    await host.runContext(
      [
        systemEntry,
        userZero,
        textMessage("user", "first middle version"),
        textMessage("assistant", "a1"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 1_000 }), context);

    // Step 2 cuts/replaces the middle message after `prepend + system + user0` while keeping
    // that exact 3-message leading prefix (`user` prepend, `system`, first `user`).
    await host.runContext(
      [
        systemEntry,
        userZero,
        textMessage("user", "COMPLETELY DIFFERENT MIDDLE MESSAGE WITH MORE WORDS"),
        textMessage("assistant", "a2"),
        textMessage("user", "trailing question"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 2_000 }), context);

    // Step 3 also edits `user0`, moving the cut one message earlier (`prepend + system` only).
    await host.runContext(
      [
        systemEntry,
        textMessage("user", "CHANGED LEADING USER PROMPT"),
        textMessage("user", "first middle version"),
        textMessage("assistant", "a1"),
      ],
      context,
    );
    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 3_000 }), context);

    const prependPlusSystem = sumBaselineTokens([
      textTokens("user", "preamble"),
      systemTokens("system base", {}),
    ]);
    const prependSystemUserZero =
      prependPlusSystem + textTokens("user", "stable leading user prompt").tokens;

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(3);
    expect(receipts[1]?.prefixCommonTokensEst).toBe(prependSystemUserZero);
    expect(receipts[1]?.prefixCommonTokensEst).toBeGreaterThan(0);
    expect(receipts[1]?.prefixCommonTokensEst).toBeLessThan(receipts[1]?.prefixTotalTokensEst ?? 0);
    expect(receipts[2]?.prefixCommonTokensEst).toBe(prependPlusSystem);
    expect(receipts[2]?.prefixCommonTokensEst).toBeLessThan(prependSystemUserZero);
  });

  test("emits at most one receipt when the same assistant `message_end` is delivered twice after a successful step", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "once")], context);

    const response = assistantMessage({ timestamp: T0 + 1_000 });
    const firstResults = await host.runMessageEnd(response, context);
    const secondResults = await host.runMessageEnd(response, context);
    expect(firstResults).toEqual([undefined]);
    expect(secondResults).toEqual([undefined]);

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.endedAtMs).toBe(T0 + 1_000);
    expect(host.uiNotify).not.toHaveBeenCalled();
  });

  test("captures post-trim replacement notices after `runTrim` runs under threshold pressure", async () => {
    const host = await setupHarness({
      contextManagement: {
        enabled: true,
        ratio: 0.2,
        hardCapTokens: 100_000,
        keepRecentTurns: 1,
      },
    });
    const context: TestContext = {
      ...host.contextFor(),
      getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000 }),
    };
    const alphaSecret = `OLD_TOOL_SECRET_MARKER_ALPHA_${"a".repeat(4_000)}`;
    const betaSecret = `OLD_TOOL_SECRET_MARKER_BETA_${"b".repeat(4_000)}`;
    const recentSecret = `RECENT_TOOL_KEPT_${"c".repeat(200)}`;
    const input = [
      textMessage("user", "start work"),
      toolResultMessage("t-old-1", [{ type: "text", text: alphaSecret }]),
      toolResultMessage("t-old-2", [{ type: "text", text: betaSecret }]),
      toolResultMessage("t-recent", [{ type: "text", text: recentSecret }]),
    ];

    const outgoing = await host.runContext(input, context);
    // Confirm trim actually fired and replaced at least one old tool result in place.
    const replacedOld = outgoing.filter(item => isRecord(item) && item.toolCallId === "t-old-1");
    expect(replacedOld).toHaveLength(1);
    const replacedContent = JSON.stringify(replacedOld[0]);
    expect(replacedContent).toContain("omitted-");
    expect(replacedContent).not.toContain("OLD_TOOL_SECRET_MARKER_ALPHA");

    await host.runMessageEnd(assistantMessage({ timestamp: T0 + 5_000 }), context);
    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);

    // Captured baseline token total must match post-trim `outgoing` text/`toolResult` parts,
    // proving capture ran after `runTrim` in-place mutations (far smaller than raw originals).
    const expectedPostTrimTokens = outgoing.reduce<number>((total, item) => {
      if (!isRecord(item) || !Array.isArray(item.content)) return total;
      if (item.role === "user") {
        const text = item.content
          .map(block => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
          .join("");
        return total + cacheMessageFromParts("user", [{ type: "text", text }]).tokens;
      }
      if (item.role === "toolResult") {
        const value = item.content
          .map(block => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
          .join("\n\n");
        return (
          total
          + cacheMessageFromParts("toolResult", [
            {
              type: "tool-result",
              id: typeof item.toolCallId === "string" ? item.toolCallId : "",
              name: typeof item.toolName === "string" ? item.toolName : "",
              result: { type: "text", value },
            },
          ]).tokens
        );
      }
      return total;
    }, 0);
    expect(receipts[0]?.prefixTotalTokensEst).toBe(expectedPostTrimTokens);
    // Untrimmed raw strings alone had > 4,000 tokens; captured baseline is far smaller.
    expect(receipts[0]?.prefixTotalTokensEst ?? 0).toBeLessThan(2_000);
    // Only the `trim` receipt besides `cache-step` in the log.
    expect(await host.readNonCacheStepReceipts()).toHaveLength(1);

    const rawLog = await host.receiptLogText();
    expect(rawLog).not.toContain("OLD_TOOL_SECRET_MARKER_ALPHA");
    expect(rawLog).not.toContain("OLD_TOOL_SECRET_MARKER_BETA");
  });

  test("records subscription `costUsd: 0` faithfully alongside non-zero `cacheRead` and `input`", async () => {
    const host = await setupHarness();
    const context = host.contextFor();
    await host.runContext([textMessage("user", "subscription request")], context);
    await host.runMessageEnd(
      assistantMessage({
        usage: usageOf({
          input: 450,
          cacheRead: 8_000,
          cacheWrite: 0,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
            totalFromProvider: true,
          },
        }),
      }),
      context,
    );

    const receipts = await host.readCacheSteps();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      input: 450,
      cacheRead: 8_000,
      cacheWrite: 0,
      costUsd: 0,
    });
  });

  test("leaves live decisions (trim output, trim receipts, compaction dispatch, UI) unchanged when `message_end` telemetry does not run", async () => {
    const config = {
      contextManagement: {
        enabled: true,
        ratio: 0.2,
        hardCapTokens: 100_000,
        keepRecentTurns: 1,
        compactOnComplete: true,
        compactFloorTokens: 10_000,
      },
    };
    // Both hosts run `operatorPi` (`context` capture still runs on both); the
    // control omits `message_end` dispatches so pairing and receipt IO never run on it.
    const controlHost = await setupHarness(config);
    const observedHost = await setupHarness(config);

    vi.useFakeTimers({ now: T0 });
    try {
      const controlContext: TestContext = {
        ...controlHost.contextFor("session-decision-control", controlHost.sessionDirectory),
        getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000 }),
      };
      const observedContext: TestContext = {
        ...observedHost.contextFor("session-decision-observed", observedHost.sessionDirectory),
        getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000 }),
      };

      const makeTurnMessages = (turnLabel: string) => [
        textMessage("user", `task start ${turnLabel}`),
        toolResultMessage("tc-a", [{ type: "text", text: "a".repeat(3_000) }]),
        toolResultMessage("tc-b", [{ type: "text", text: "b".repeat(3_000) }]),
        toolResultMessage("tc-c", [{ type: "text", text: "c".repeat(3_000) }]),
      ];

      // Turn 1
      const controlFirstTurn = await controlHost.runContext(
        makeTurnMessages("one"),
        controlContext,
      );
      const observedFirstTurn = await observedHost.runContext(
        makeTurnMessages("one"),
        observedContext,
      );
      await observedHost.runMessageEnd(
        assistantMessage({ timestamp: T0 + 1_000 }),
        observedContext,
      );

      // Turn 2 (different input so session step 2 is not pure identical replay)
      const controlSecondTurn = await controlHost.runContext(
        makeTurnMessages("two"),
        controlContext,
      );
      const observedSecondTurn = await observedHost.runContext(
        makeTurnMessages("two"),
        observedContext,
      );
      await observedHost.runMessageEnd(
        assistantMessage({ timestamp: T0 + 2_000 }),
        observedContext,
      );

      // Trigger and settled lifecycle on both (`compact` mocked to never resolve store writes,
      // `compact` spy captures dispatch decision identically).
      for (const [host, context] of [
        [controlHost, controlContext],
        [observedHost, observedContext],
      ] as const) {
        await host.runLifecycle("agent_end", context);
        await host.runLifecycle("agent_settled", context);
      }
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      expect(observedFirstTurn).toEqual(controlFirstTurn);
      expect(observedSecondTurn).toEqual(controlSecondTurn);
      expect(await observedHost.readNonCacheStepReceipts("session-decision-observed")).toEqual(
        await controlHost.readNonCacheStepReceipts("session-decision-control"),
      );

      // Compaction decision ran non-vacuously and identically on both.
      expect(controlContext.compact).toHaveBeenCalledTimes(1);
      expect(observedContext.compact).toHaveBeenCalledTimes(1);
      expect(observedContext.compact.mock.calls[0]?.[0]?.customInstructions).toBe(
        controlContext.compact.mock.calls[0]?.[0]?.customInstructions,
      );

      // Telemetry only emitted on the observed run and never touched UI/status surfaces.
      expect(await controlHost.readCacheSteps("session-decision-control")).toHaveLength(0);
      expect(await observedHost.readCacheSteps("session-decision-observed")).toHaveLength(2);
      expect(observedHost.uiNotify.mock.calls).toEqual(controlHost.uiNotify.mock.calls);
      expect(observedHost.uiSetStatus.mock.calls).toEqual(controlHost.uiSetStatus.mock.calls);
      expect(observedContext.abort).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
