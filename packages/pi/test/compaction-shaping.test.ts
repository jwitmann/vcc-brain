import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  PENDING_REQUEST_TTL_MS,
  registerPiCompactionLifecycle,
} from "../src/compaction-shaping.ts";
import {
  isPiTuckPresent,
  piAgentDir,
  piStateRoots,
  registerPiContextManagement,
  resolvePiTuckPresent,
  syncPiSessionRecallToolActivity,
} from "../src/context-handler.ts";
import {
  createPiSessionRuntime,
  ensurePiSessionHydrated,
  type PiSessionRuntime,
  piShouldSuppressCompactionRequest,
  setPiBrainAvailable,
} from "../src/session-runtime.ts";

type Handler = (event: never, context: never) => Promise<unknown> | unknown;

function makeContext(sessionID: string, sessionDir: string) {
  return {
    cwd: process.env.HOME ?? "",
    hasUI: false,
    getContextUsage: () => ({ tokens: 95_000, contextWindow: 100_000, percent: 95 }),
    sessionManager: {
      getSessionId: () => sessionID,
      getSessionDir: () => sessionDir,
    },
    ui: {
      setStatus: vi.fn(),
      notify: vi.fn(),
      theme: { fg: (_color: string, text: string) => text },
    },
  };
}

describe("registerPiCompactionLifecycle", () => {
  let dir = "";
  let home = "";
  let runtime: PiSessionRuntime;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-lifecycle-"));
    home = await mkdtemp(join(tmpdir(), "pi-lifecycle-home-"));
    runtime = createPiSessionRuntime();
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function writeProjectConfig(block: Record<string, unknown>): Promise<void> {
    await mkdir(join(home, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(home, ".vcc-brain", "config.json"),
      JSON.stringify({ contextManagement: block }),
      "utf8",
    );
  }

  function extension(targetRuntime: PiSessionRuntime) {
    const handlers = new Map<string, Handler>();
    registerPiCompactionLifecycle(
      {
        on: (event: string, handler: Handler) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      targetRuntime,
    );
    return handlers;
  }

  function compactEvent(
    reason: "manual" | "threshold" | "overflow" = "manual",
    fromExtension = false,
    summary = "summary body text",
    tokensBefore = 120_000,
  ) {
    return {
      type: "session_compact",
      reason,
      fromExtension,
      willRetry: false,
      compactionEntry: { summary, tokensBefore, firstKeptEntryId: "kept-id" },
    };
  }

  test("registers no session_before_compact override handler", async () => {
    await writeProjectConfig({ enabled: true });
    const handlers = extension(runtime);
    expect(handlers.has("session_before_compact")).toBe(false);
    expect(handlers.has("session_compact")).toBe(true);
    expect(handlers.has("session_compact_failed")).toBe(true);
  });

  test("matched backstop self-request records shaped engine and trigger/summarized parity", async () => {
    await writeProjectConfig({ enabled: true });
    const sessionID = "s-shaped";
    setPiBrainAvailable(runtime, sessionID, true);
    runtime.pendingCompactionRequests.set(sessionID, {
      cause: "task-complete",
      estimate: 95_000,
      shapedInstructions: true,
      at: Date.now(),
    });
    runtime.triggerState.set(sessionID, { fired: { "task-complete": 95_000 } });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact");
    if (!handler) throw new Error("session_compact not registered");
    await handler(compactEvent("manual", false) as never, makeContext(sessionID, dir) as never);

    const receipts = await readReceipts(piStateRoots(dir).receiptRoot, sessionID);
    expect(receipts.ok).toBe(true);
    if (!receipts.ok) return;
    expect(receipts.value).toHaveLength(1);
    const receipt = receipts.value[0];
    if (receipt?.kind !== "compact") throw new Error("expected compact receipt");
    expect(receipt.engine).toBe("shaped");
    expect(receipt.trigger).toBe("task-complete");
    expect(receipt.summarized).toBe(95_000);
    expect(typeof receipt.summaryTokens).toBe("number");
    expect(receipt.summaryTokens ?? 0).toBeGreaterThan(0);
    expect(typeof runtime.lastCompactionAtBySession.get(sessionID)).toBe("number");
    expect(runtime.pendingCompactionRequests.has(sessionID)).toBe(false);

    const restarted = createPiSessionRuntime();
    await ensurePiSessionHydrated(
      restarted,
      piStateRoots(dir).receiptRoot,
      piStateRoots(dir).base,
      sessionID,
    );
    expect(restarted.triggerState.get(sessionID)?.fired).toEqual({ "task-complete": 95_000 });
  });

  test("pi-tuck executed cut for a Brain request records unknown engine and keeps parity", async () => {
    await writeProjectConfig({ enabled: true });
    const sessionID = "s-coexist-cut";
    setPiBrainAvailable(runtime, sessionID, true);
    runtime.pendingCompactionRequests.set(sessionID, {
      cause: "task-complete",
      estimate: 95_000,
      shapedInstructions: false,
      at: Date.now(),
    });
    runtime.triggerState.set(sessionID, { fired: { "task-complete": 95_000 } });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact");
    if (!handler) throw new Error("session_compact not registered");
    await handler(
      compactEvent("manual", true, "pi-tuck summary", 130_000) as never,
      makeContext(sessionID, dir) as never,
    );

    const receipts = await readReceipts(piStateRoots(dir).receiptRoot, sessionID);
    expect(receipts.ok && receipts.value).toHaveLength(1);
    if (!receipts.ok) return;
    const receipt = receipts.value[0];
    if (receipt?.kind !== "compact") throw new Error("expected compact receipt");
    expect(receipt.engine).toBe("unknown");
    expect(receipt.trigger).toBe("task-complete");
    expect(receipt.summarized).toBe(95_000);
    expect(typeof receipt.summaryTokens).toBe("number");

    const restarted = createPiSessionRuntime();
    await ensurePiSessionHydrated(
      restarted,
      piStateRoots(dir).receiptRoot,
      piStateRoots(dir).base,
      sessionID,
    );
    expect(restarted.triggerState.get(sessionID)?.fired).toEqual({ "task-complete": 95_000 });
  });

  test("host-initiated threshold cut records manual so restart hydration does not stamp fired", async () => {
    await writeProjectConfig({ enabled: true });
    const sessionID = "s-host-cut";
    setPiBrainAvailable(runtime, sessionID, true);
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact");
    if (!handler) throw new Error("session_compact not registered");
    await handler(compactEvent("threshold", false) as never, makeContext(sessionID, dir) as never);

    const receipts = await readReceipts(piStateRoots(dir).receiptRoot, sessionID);
    expect(receipts.ok && receipts.value).toHaveLength(1);
    if (!receipts.ok) return;
    const receipt = receipts.value[0];
    if (receipt?.kind !== "compact") throw new Error("expected compact receipt");
    expect(receipt.trigger).toBe("manual");
    expect(receipt.engine).toBe("unknown");
    expect(typeof receipt.summaryTokens).toBe("number");

    const restarted = createPiSessionRuntime();
    await ensurePiSessionHydrated(
      restarted,
      piStateRoots(dir).receiptRoot,
      piStateRoots(dir).base,
      sessionID,
    );
    expect(restarted.triggerState.get(sessionID)?.fired).toEqual({});
  });

  test("expired pending request is ignored and deleted", async () => {
    await writeProjectConfig({ enabled: true });
    const sessionID = "s-expired";
    setPiBrainAvailable(runtime, sessionID, true);
    runtime.pendingCompactionRequests.set(sessionID, {
      cause: "ratio",
      estimate: 90_000,
      shapedInstructions: true,
      at: Date.now() - PENDING_REQUEST_TTL_MS - 10_000,
    });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact");
    if (!handler) throw new Error("session_compact not registered");
    await handler(compactEvent("manual", false) as never, makeContext(sessionID, dir) as never);

    const receipts = await readReceipts(piStateRoots(dir).receiptRoot, sessionID);
    expect(receipts.ok && receipts.value).toHaveLength(1);
    if (!receipts.ok) return;
    const receipt = receipts.value[0];
    expect(receipt?.kind === "compact" && receipt.trigger).toBe("manual");
    expect(runtime.pendingCompactionRequests.has(sessionID)).toBe(false);
  });

  test("completion timestamp and pending cleanup run when context management is disabled", async () => {
    await writeProjectConfig({ enabled: false });
    const sessionID = "s-disabled";
    runtime.pendingCompactionRequests.set(sessionID, {
      cause: "ratio",
      estimate: 90_000,
      shapedInstructions: true,
      at: Date.now(),
    });
    runtime.lastCompactionFailure.set(sessionID, { at: Date.now(), estimate: 80_000 });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact");
    if (!handler) throw new Error("session_compact not registered");
    await handler(compactEvent("manual", false) as never, makeContext(sessionID, dir) as never);

    expect(typeof runtime.lastCompactionAtBySession.get(sessionID)).toBe("number");
    expect(runtime.pendingCompactionRequests.has(sessionID)).toBe(false);
    expect(runtime.lastCompactionFailure.has(sessionID)).toBe(false);
    const receipts = await readReceipts(piStateRoots(dir).receiptRoot, sessionID);
    expect(receipts.ok && receipts.value).toEqual([]);
  });

  test("session_compact_failed on non-abort failure deletes pending and records failure backoff", async () => {
    await writeProjectConfig({ enabled: true });
    const sessionID = "s-failed";
    runtime.pendingCompactionRequests.set(sessionID, {
      cause: "ratio",
      estimate: 95_000,
      shapedInstructions: true,
      at: Date.now(),
    });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact_failed");
    if (!handler) throw new Error("session_compact_failed not registered");
    await handler(
      {
        type: "session_compact_failed",
        reason: "manual",
        aborted: false,
        errorMessage: "Compaction failed: provider timeout",
      } as never,
      makeContext(sessionID, dir) as never,
    );

    expect(runtime.pendingCompactionRequests.has(sessionID)).toBe(false);
    expect(runtime.lastCompactionAtBySession.has(sessionID)).toBe(false);
    expect(piShouldSuppressCompactionRequest(runtime, sessionID, 95_000, 100_000, Date.now())).toBe(
      true,
    );
  });

  test("session_compact_failed with aborted true (pi-tuck refusal or user abort) deletes pending without backoff", async () => {
    await writeProjectConfig({ enabled: true });
    const handlers = extension(runtime);
    const handler = handlers.get("session_compact_failed");
    if (!handler) throw new Error("session_compact_failed not registered");

    for (const [index, reason] of (["threshold", "manual"] as const).entries()) {
      const sessionID = `s-aborted-${String(index)}`;
      runtime.pendingCompactionRequests.set(sessionID, {
        cause: "task-complete",
        estimate: 95_000,
        shapedInstructions: false,
        at: Date.now(),
      });
      await handler(
        {
          type: "session_compact_failed",
          reason,
          aborted: true,
          fromExtension: false,
          willRetry: false,
        } as never,
        makeContext(sessionID, dir) as never,
      );

      expect(runtime.pendingCompactionRequests.has(sessionID)).toBe(false);
      expect(runtime.lastCompactionFailure.has(sessionID)).toBe(false);
      expect(
        piShouldSuppressCompactionRequest(runtime, sessionID, 95_000, 100_000, Date.now()),
      ).toBe(false);
    }
  });
});

describe("pi-tuck runtime-artifact detection and loadout filter", () => {
  let home = "";

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "pi-tuck-detect-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function mockPi(options: {
    tools?: readonly Record<string, unknown>[];
    commands?: readonly Record<string, unknown>[];
    active?: readonly string[];
  }) {
    let active = [...(options.active ?? [])];
    const setActiveTools = vi.fn((names: string[]) => {
      active = [...names];
    });
    const getAllTools = vi.fn(() => options.tools ?? []);
    const getCommands = vi.fn(() => options.commands ?? []);
    return {
      pi: {
        getAllTools,
        getCommands,
        getActiveTools: () => [...active],
        setActiveTools,
        on: vi.fn(),
        registerTool: vi.fn(),
      } as unknown as ExtensionAPI,
      getAllTools,
      setActiveTools,
      currentActive: () => [...active],
    };
  }

  test("detects pi-tuck from tuck_recall tool without pi-tuck.json and memoizes", () => {
    const agentDir = piAgentDir(home);
    expect(existsSync(join(agentDir, "pi-tuck.json"))).toBe(false);
    const { pi, getAllTools } = mockPi({
      tools: [
        {
          name: "tuck_recall",
          sourceInfo: { source: "npm:pi-tuck", path: "/any/p", origin: "package", scope: "user" },
        },
      ],
    });
    expect(isPiTuckPresent(pi, home)).toBe(true);
    const runtime = createPiSessionRuntime();
    expect(resolvePiTuckPresent(runtime, pi, home)).toBe(true);
    expect(resolvePiTuckPresent(runtime, pi, home)).toBe(true);
    expect(getAllTools.mock.calls.length).toBeLessThanOrEqual(2);
  });

  test("detects pi-tuck from declared package source and from tuck commands", () => {
    expect(
      isPiTuckPresent(
        mockPi({
          tools: [
            {
              name: "other_tool",
              sourceInfo: {
                source: "npm:pi-tuck",
                origin: "package",
                path: "/random/clone/index.ts",
              },
            },
          ],
        }).pi,
        home,
      ),
    ).toBe(true);
    expect(isPiTuckPresent(mockPi({ commands: [{ name: "tuck" }] }).pi, home)).toBe(true);
    expect(isPiTuckPresent(mockPi({ commands: [{ name: "tuck-incident" }] }).pi, home)).toBe(true);
  });

  test("never treats a local folder named pi-tuck or loose package prefix as pi-tuck", () => {
    expect(
      isPiTuckPresent(
        mockPi({
          tools: [
            {
              name: "unrelated_tool",
              sourceInfo: {
                source: "local",
                origin: "top-level",
                path: "/home/dev/pi-tuck/index.ts",
              },
            },
          ],
        }).pi,
        home,
      ),
    ).toBe(false);
    expect(
      isPiTuckPresent(
        mockPi({
          tools: [
            {
              name: "other",
              sourceInfo: { source: "npm:pi-tuck-extra", origin: "package", path: "/x" },
            },
          ],
        }).pi,
        home,
      ),
    ).toBe(false);
    expect(isPiTuckPresent(mockPi({}).pi, home)).toBe(false);
  });

  test("uses pi-tuck.json as supplementary marker and respects PI_CODING_AGENT_DIR", async () => {
    const customAgent = join(home, "custom-agent-dir");
    await mkdir(customAgent, { recursive: true });
    await writeFile(join(customAgent, "pi-tuck.json"), "{}", "utf8");
    vi.stubEnv("PI_CODING_AGENT_DIR", customAgent);
    expect(isPiTuckPresent(mockPi({}).pi, home)).toBe(true);
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    await mkdir(piAgentDir(home), { recursive: true });
    await writeFile(join(piAgentDir(home), "pi-tuck.json"), "{}", "utf8");
    expect(isPiTuckPresent(mockPi({}).pi, home)).toBe(true);
  });

  test("syncPiSessionRecallToolActivity removes only session recall/search tools and is idempotent", () => {
    const { pi, setActiveTools, currentActive } = mockPi({
      active: [
        "read",
        "tuck_recall",
        "vcc-brain-recall",
        "vcc-brain-search",
        "vcc-brain-read_omitted",
        "vcc-brain-search-sessions",
      ],
    });
    syncPiSessionRecallToolActivity(pi, true);
    expect(currentActive()).toEqual([
      "read",
      "tuck_recall",
      "vcc-brain-read_omitted",
      "vcc-brain-search-sessions",
    ]);
    expect(setActiveTools).toHaveBeenCalledTimes(1);

    syncPiSessionRecallToolActivity(pi, true);
    expect(setActiveTools).toHaveBeenCalledTimes(1);
  });

  test("syncPiSessionRecallToolActivity never strips or re-adds in backstop", () => {
    const { pi, setActiveTools, currentActive } = mockPi({
      active: ["read", "vcc-brain-recall"],
    });
    syncPiSessionRecallToolActivity(pi, false);
    expect(setActiveTools).not.toHaveBeenCalled();
    expect(currentActive()).toEqual(["read", "vcc-brain-recall"]);
  });

  test("registerPiContextManagement session_start applies activity filter under pi-tuck", () => {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    const sessionTools = [
      "read",
      "tuck_recall",
      "vcc-brain-recall",
      "vcc-brain-search",
      "vcc-brain-read_omitted",
    ];
    let active = [...sessionTools];
    const pi = {
      registerTool: vi.fn(),
      on: (event: string, handler: (...args: never[]) => unknown) => handlers.set(event, handler),
      getAllTools: () => [{ name: "tuck_recall" }],
      getCommands: () => [],
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => {
        active = [...names];
      },
    } as unknown as ExtensionAPI;
    const runtime = createPiSessionRuntime();
    registerPiContextManagement(pi, runtime);
    const start = handlers.get("session_start");
    expect(start).toBeDefined();
    start?.(undefined as never, { sessionManager: { getSessionId: () => "s1" } } as never);
    expect(active).toEqual(["read", "tuck_recall", "vcc-brain-read_omitted"]);
  });
});
