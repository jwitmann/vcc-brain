import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const core = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: core.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: core.renderPreamble,
}));

import operatorPi from "../src/index.ts";

type TestContext = {
  readonly cwd: string;
  readonly hasUI: boolean;
  readonly abort: ReturnType<typeof vi.fn>;
  readonly sessionManager: {
    readonly getSessionId: ReturnType<typeof vi.fn>;
    readonly getSessionDir: ReturnType<typeof vi.fn>;
  };
  readonly ui: {
    readonly notify: ReturnType<typeof vi.fn>;
    readonly setStatus: ReturnType<typeof vi.fn>;
    readonly theme: { readonly fg: ReturnType<typeof vi.fn> };
  };
};

type ContextHandler = (
  event: { readonly messages: unknown[] },
  context: TestContext,
) => Promise<{ readonly messages: unknown[] }>;
type LifecycleHandler = (event: object, context: TestContext) => void;

beforeEach(() => {
  core.loadMemorySnapshot.mockReset();
  core.renderPreamble.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
});

test("coalesces rendering and reuses the complete synthetic message", async () => {
  const deferred = Promise.withResolvers<object>();
  core.loadMemorySnapshot.mockReturnValue(deferred.promise);
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const extension = await createExtension();
  const context = createContext();

  const firstPending = extension.context({ messages: [] }, context);
  const secondPending = extension.context({ messages: [] }, context);
  expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();

  deferred.resolve({});
  const [first, second] = await Promise.all([firstPending, secondPending]);
  expect(first.messages[0]).toBe(second.messages[0]);
  expect(first.messages[0]).toEqual({
    role: "user",
    content: [{ type: "text", text: "preamble" }],
    timestamp: expect.any(Number),
  });

  const repeated = await extension.context({ messages: [] }, context);
  expect(repeated.messages[0]).toBe(first.messages[0]);
  expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();
});

test("re-renders the cached preamble when the redact policy flips", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const home = await agentTestHome({});
  try {
    const extension = await createExtension();
    const context = { ...createContext(), cwd: home };
    await extension.context({ messages: [] }, context);
    await extension.context({ messages: [] }, context);
    expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();

    // A mid-session policy flip (preset change) must not keep serving the
    // render scrubbed under the old policy.
    await mkdir(join(home, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(home, ".vcc-brain", "config.json"),
      JSON.stringify({ agents: {}, redact: { preset: "strict" } }),
    );
    await extension.context({ messages: [] }, context);
    expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);

    // The flipped policy is now the cached one: no further re-render.
    await extension.context({ messages: [] }, context);
    expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("sets and clears the local-build status with the session lifecycle", async () => {
  const extension = await createExtension();
  const context = createContext();

  extension.start({}, context);
  extension.shutdown({}, context);

  expect(context.ui.setStatus).toHaveBeenNthCalledWith(
    1,
    "__operator",
    "\u001B[35m· VCC Brain Active (Local Build)\u001B[39m",
  );
  expect(context.ui.setStatus).toHaveBeenNthCalledWith(2, "__operator", undefined);
});

test("injects a canonical load diagnostic and shows one recovery notice", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: false, content: "canonical diagnostic" });
  const extension = await createExtension();
  const context = createContext();

  const first = await extension.context({ messages: [] }, context);
  const second = await extension.context({ messages: [] }, context);

  expect(first.messages[0]).toMatchObject({
    role: "user",
    content: [{ type: "text", text: "canonical diagnostic" }],
  });
  expect(second.messages[0]).toBe(first.messages[0]);
  expect(context.ui.notify).toHaveBeenCalledOnce();
  expect(context.ui.setStatus).toHaveBeenCalledWith(
    "__operator",
    "[error] · VCC Brain Unavailable",
  );
  expect(context.abort).not.toHaveBeenCalled();
});

test("aborts affected calls but retries the render on the next turn", async () => {
  core.loadMemorySnapshot.mockRejectedValue(new Error("read failed"));
  const extension = await createExtension();
  const context = createContext();
  const original = [{ role: "user", content: "request" }];
  const provider = vi.fn();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await extension.context({ messages: original }, context);
    if (context.abort.mock.calls.length === 0) provider(result.messages);
    expect(result.messages).toBe(original);
  }

  // Both calls abort (fail closed, no fallback preamble), but the second
  // call re-renders instead of replaying the cached rejection: a transient
  // failure must not poison every later turn until session restart. The
  // user-visible notice stays once-per-session.
  expect(context.abort).toHaveBeenCalledTimes(2);
  expect(context.ui.notify).toHaveBeenCalledOnce();
  expect(context.ui.setStatus).toHaveBeenCalledWith("__operator", "[error] · VCC Brain Error");
  expect(provider).not.toHaveBeenCalled();
  expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
});

test("a new session never inherits the previous session's preamble", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble
    .mockReturnValueOnce({ loaded: true, initialized: true, content: "first-preamble" })
    .mockReturnValueOnce({ loaded: true, initialized: true, content: "second-preamble" });
  const extension = await createExtension();
  const firstContext = {
    ...createContext(),
    sessionManager: {
      getSessionId: vi.fn(() => "session-a"),
      getSessionDir: vi.fn(() => "/tmp/a"),
    },
  };
  const secondContext = {
    ...createContext(),
    sessionManager: {
      getSessionId: vi.fn(() => "session-b"),
      getSessionDir: vi.fn(() => "/tmp/b"),
    },
  };

  const first = await extension.context({ messages: [] }, firstContext);
  expect(first.messages[0]).toMatchObject({
    content: [{ type: "text", text: "first-preamble" }],
  });
  // No shutdown in between: the session change alone evicts the cache and
  // re-renders, so session B never runs on session A's preamble.
  const second = await extension.context({ messages: [] }, secondContext);
  expect(second.messages[0]).toMatchObject({
    content: [{ type: "text", text: "second-preamble" }],
  });
  expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
});

test("clears cached state on session shutdown", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble
    .mockReturnValueOnce({ loaded: true, content: "first" })
    .mockReturnValueOnce({ loaded: true, content: "second" });
  const extension = await createExtension();
  const context = createContext();

  const first = await extension.context({ messages: [] }, context);
  extension.shutdown({}, context);
  const second = await extension.context({ messages: [] }, context);

  expect(first.messages[0]).not.toBe(second.messages[0]);
  expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
});

test("a stale render from a replaced session never commits", async () => {
  const firstRender = Promise.withResolvers<object>();
  const secondRender = Promise.withResolvers<object>();
  core.loadMemorySnapshot
    .mockImplementationOnce(() => firstRender.promise)
    .mockImplementationOnce(() => secondRender.promise);
  // Queued values follow completion order: the replacement session's
  // renderMessage finishes first, so its renderPreamble call consumes the
  // first queued value even though its loadMemorySnapshot ran second.
  core.renderPreamble
    .mockReturnValueOnce({ loaded: true, initialized: true, content: "second-preamble" })
    .mockReturnValueOnce({ loaded: true, initialized: true, content: "first-preamble" });
  const extension = await createExtension();

  const firstPending = extension.context({ messages: [] }, createContext());
  // Session replacement clears the cache and invalidates the flying render.
  extension.shutdown({}, createContext());
  const secondPending = extension.context({ messages: [] }, createContext());

  secondRender.resolve({});
  const second = await secondPending;
  expect(second.messages[0]).toMatchObject({
    content: [{ type: "text", text: "second-preamble" }],
  });

  // The replaced session's render resolves late: the epoch guard sees the
  // shutdown bump and returns the request untouched, committing nothing.
  firstRender.resolve({});
  const first = await firstPending;
  expect(first.messages).toEqual([]);

  const third = await extension.context({ messages: [] }, createContext());
  expect(third.messages[0]).toBe(second.messages[0]);
  expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
});

test("an uninitialized Brain disables trim and records one refusal", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-brain-home-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-brain-session-"));
  try {
    await mkdir(join(home, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(home, ".vcc-brain", "config.json"),
      JSON.stringify({ contextManagement: { enabled: true } }),
    );
    vi.stubEnv("HOME", home);
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({
      loaded: true,
      initialized: false,
      content: "preamble",
    });
    const extension = await createExtension();
    const context = {
      ...createContext(),
      cwd: home,
      sessionManager: {
        getSessionId: vi.fn(() => "brainless-session"),
        getSessionDir: vi.fn(() => sessionDir),
      },
    };
    const toolOutput = `output ${"x".repeat(5000)}`;
    const firstMessages = [
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: toolOutput }] },
    ];
    const first = await extension.context({ messages: firstMessages }, context);
    // No omission notice: trim stayed off without the Brain prerequisite.
    expect(JSON.stringify(first.messages)).not.toContain("omitted-");
    expect(JSON.stringify(first.messages)).toContain(toolOutput.slice(0, 100));
    const receiptFile = join(sessionDir, "vcc-brain", "receipts", "brainless-session.log");
    const refused = await readFile(receiptFile, "utf8");
    expect(refused).toContain('"kind":"refusal"');
    expect(refused).toContain('"reason":"brain-unavailable"');
    // A second gated pass adds no second receipt line.
    const secondMessages = [
      { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: toolOutput }] },
    ];
    await extension.context({ messages: secondMessages }, context);
    expect(await readFile(receiptFile, "utf8")).toBe(refused);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});

async function createExtension(): Promise<{
  readonly context: ContextHandler;
  readonly start: LifecycleHandler;
  readonly shutdown: LifecycleHandler;
}> {
  const handlers = new Map<string, unknown>();
  await operatorPi({
    on: (event: string, handler: unknown) => handlers.set(event, handler),
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
  } as unknown as ExtensionAPI);
  return {
    context: handlers.get("context") as ContextHandler,
    start: handlers.get("session_start") as LifecycleHandler,
    shutdown: handlers.get("session_shutdown") as LifecycleHandler,
  };
}

function createContext(): TestContext {
  return {
    cwd: "/project",
    hasUI: true,
    abort: vi.fn(),
    sessionManager: {
      getSessionId: vi.fn(() => "test-session"),
      getSessionDir: vi.fn(() => "/tmp/pi-test-session"),
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      theme: { fg: vi.fn((color: string, text: string) => `[${color}] ${text}`) },
    },
  };
}

test("a Brain deleted mid-session fails closed on the next cache-served event", async () => {
  const { piCachedRootsMissing } = await import("../src/index.ts");
  expect(await piCachedRootsMissing([])).toBe(false);
  const home = await mkdtemp(join(tmpdir(), "pi-reval-home-"));
  const project = await mkdtemp(join(tmpdir(), "pi-reval-project-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-reval-session-"));
  try {
    await mkdir(join(project, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(project, ".vcc-brain", "config.json"),
      JSON.stringify({ contextManagement: { enabled: true } }),
    );
    // A brain root that exists at render time: the user partition dir.
    await mkdir(join(home, ".vcc-brain", "user"), { recursive: true });
    expect(await piCachedRootsMissing([join(home, ".vcc-brain", "user")])).toBe(false);
    expect(await piCachedRootsMissing([join(home, ".vcc-brain", "user", "gone")])).toBe(true);
    vi.stubEnv("HOME", home);
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble
      .mockReturnValueOnce({ loaded: true, initialized: true, content: "preamble" })
      .mockReturnValue({ loaded: false, content: "canonical diagnostic" });
    const extension = await createExtension();
    const context = {
      ...createContext(),
      cwd: project,
      sessionManager: {
        getSessionId: vi.fn(() => "reval-session"),
        getSessionDir: vi.fn(() => sessionDir),
      },
    };
    const first = await extension.context({ messages: [] }, context);
    expect(first.messages[0]).toMatchObject({
      content: [{ type: "text", text: "preamble" }],
    });
    const receiptFile = join(sessionDir, "vcc-brain", "receipts", "reval-session.log");
    // No refusal while the Brain is present: trim ran with the prerequisite.
    await expect(readFile(receiptFile, "utf8").catch(() => null)).resolves.toBeNull();
    // Delete the brain mid-session: the next event must not trust the warm
    // cache. It re-renders fresh (loaded false), shows the recovery notice,
    // and records the brain-unavailable refusal instead of trimming.
    await rm(join(home, ".vcc-brain"), { recursive: true, force: true });
    const second = await extension.context({ messages: [] }, context);
    expect(second.messages[0]).toMatchObject({
      content: [{ type: "text", text: "canonical diagnostic" }],
    });
    expect(context.ui.notify).toHaveBeenCalledWith(
      "VCC Brain memory failed to load. The agent is attempting to recover.",
      "error",
    );
    const refused = await readFile(receiptFile, "utf8");
    expect(refused).toContain('"kind":"refusal"');
    expect(refused).toContain('"reason":"brain-unavailable"');
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("reads contextManagement from <project>/.vcc-brain/config.json live per event and never from settings.json", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-live-home-"));
  const project = await mkdtemp(join(tmpdir(), "pi-live-project-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-live-session-"));
  try {
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true, ratio: 0.1 } } }),
    );
    vi.stubEnv("HOME", home);
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({
      loaded: true,
      initialized: true,
      content: "preamble",
    });
    const extension = await createExtension();
    const context = {
      ...createContext(),
      cwd: project,
      hasUI: false,
      getContextUsage: () => ({ tokens: 60000, contextWindow: 100000, percent: 60 }),
      sessionManager: {
        getSessionId: vi.fn(() => "live-config-session"),
        getSessionDir: vi.fn(() => sessionDir),
      },
    };
    const makeMessages = () => [
      {
        role: "toolResult",
        toolCallId: "c1",
        content: [{ type: "text", text: `out ${"x".repeat(5000)}` }],
      },
      {
        role: "toolResult",
        toolCallId: "c2",
        content: [{ type: "text", text: `out ${"y".repeat(5000)}` }],
      },
      {
        role: "toolResult",
        toolCallId: "c3",
        content: [{ type: "text", text: `out ${"z".repeat(5000)}` }],
      },
      {
        role: "toolResult",
        toolCallId: "c4",
        content: [{ type: "text", text: `out ${"w".repeat(5000)}` }],
      },
    ];

    // settings.json vcc-brain block alone must NOT enable trim on the next event.
    const before = await extension.context({ messages: makeMessages() }, context);
    expect(JSON.stringify(before.messages)).not.toContain("omitted-");
    const receiptFile = join(sessionDir, "vcc-brain", "receipts", "live-config-session.log");
    expect(await readFile(receiptFile, "utf8").catch(() => null)).toBeNull();

    // Writing project .vcc-brain/config.json takes effect on the very next
    // context event without restarting or re-registering the extension.
    await mkdir(join(project, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(project, ".vcc-brain", "config.json"),
      JSON.stringify({
        contextManagement: { enabled: true, ratio: 0.5, hardCapTokens: 500000, keepRecentTurns: 1 },
      }),
    );
    const after = await extension.context({ messages: makeMessages() }, context);
    expect(JSON.stringify(after.messages)).toContain("omitted-");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("a reminder rides one request only; the refreshed cache stays clean (H7 next event)", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-h7-home-"));
  const project = await mkdtemp(join(tmpdir(), "pi-h7-proj-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-h7-session-"));
  try {
    await mkdir(join(project, ".vcc-brain"), { recursive: true });
    await writeFile(
      join(project, ".vcc-brain", "config.json"),
      JSON.stringify({
        preambleRefresh: { enabled: true },
        brainUpdates: { enabled: true, toolCallThreshold: 1 },
      }),
    );
    await mkdir(join(project, ".vcc-brain-shared"), { recursive: true });
    const brainFile = join(project, ".vcc-brain-shared", "vcc-brain.md");
    await writeFile(brainFile, "# brain v1\n");
    vi.stubEnv("HOME", home);
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble
      .mockReturnValueOnce({ loaded: true, initialized: true, content: "preamble-v1" })
      .mockReturnValue({ loaded: true, initialized: true, content: "preamble-v2" });
    const extension = await createExtension();
    const pair = (id: string) => [
      { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }] },
      {
        role: "toolResult",
        toolCallId: id,
        isError: false,
        content: [{ type: "text", text: "out" }],
      },
    ];
    const context = {
      ...createContext(),
      cwd: project,
      getContextUsage: () => ({ tokens: 50000, contextWindow: 100000 }),
      sessionManager: {
        getSessionId: vi.fn(() => "h7-session"),
        getSessionDir: vi.fn(() => sessionDir),
      },
    } as unknown as TestContext;
    // Seed: baseline preamble, no reminder.
    const seeded = await extension.context({ messages: [] }, context);
    expect(seeded.messages[0]).toMatchObject({ content: [{ text: "preamble-v1" }] });
    // Brain moves: refresh fires and caches the reminder-free v2 base.
    await writeFile(brainFile, "# brain v2\n");
    const future = new Date(Date.now() + 60000);
    const { utimes } = await import("node:fs/promises");
    await utimes(brainFile, future, future);
    const refreshed = await extension.context({ messages: pair("a") }, context);
    expect(refreshed.messages[0]).toMatchObject({ content: [{ text: "preamble-v2" }] });
    expect(JSON.stringify(refreshed.messages[0])).not.toContain("brain-update-reminder");
    // Work crosses the threshold: the reminder rides this request only.
    const reminded = await extension.context({ messages: [...pair("a"), ...pair("b")] }, context);
    expect(JSON.stringify(reminded.messages[0])).toContain("brain-update-reminder");
    // Next event: no reminder, still the cached fresh base, no re-render.
    const next = await extension.context({ messages: [...pair("a"), ...pair("b")] }, context);
    expect(JSON.stringify(next.messages[0])).not.toContain("brain-update-reminder");
    expect(next.messages[0]).toMatchObject({ content: [{ text: "preamble-v2" }] });
    expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});

function agentTestContext(
  header: { parentSession?: string } | null,
  projectDirectory: string,
): TestContext {
  const base = createContext();
  return {
    ...base,
    cwd: projectDirectory,
    sessionManager: {
      getSessionId: base.sessionManager.getSessionId,
      getSessionDir: base.sessionManager.getSessionDir,
      getHeader: () => header,
    },
  } as unknown as TestContext;
}

async function agentTestHome(agents: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "pi-agents-home-"));
  await mkdir(join(home, ".vcc-brain"), { recursive: true });
  await writeFile(join(home, ".vcc-brain", "config.json"), JSON.stringify({ agents }));
  vi.stubEnv("HOME", home);
  return home;
}

test("skips the preamble for a subagent that opts out of memory context", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const home = await agentTestHome({ subagent: { memoryContext: false } });
  try {
    const extension = await createExtension();
    const event = await extension.context(
      { messages: [] },
      agentTestContext({ parentSession: "/p.jsonl" }, home),
    );
    expect(event.messages).toEqual([]);

    const main = await extension.context({ messages: [] }, agentTestContext(null, home));
    expect(main.messages[0]).toMatchObject({ content: [{ text: "preamble" }] });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("injects only guidance for an opted-out subagent with its own brief", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const home = await agentTestHome({
    subagent: { memoryContext: false, guidance: "Scout brief." },
  });
  try {
    const extension = await createExtension();
    const event = await extension.context(
      { messages: [] },
      agentTestContext({ parentSession: "/p.jsonl" }, home),
    );
    expect(event.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<vcc-brain-agent-guidance>\nScout brief.\n</vcc-brain-agent-guidance>",
          },
        ],
        timestamp: expect.any(Number),
      },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scrubs secrets in agent guidance before injection", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const home = await agentTestHome({
    subagent: { memoryContext: false, guidance: 'key AWS_KEY="AKIAIOSFODNN7EXAMPLE"' },
  });
  try {
    const extension = await createExtension();
    const event = await extension.context(
      { messages: [] },
      agentTestContext({ parentSession: "/p.jsonl" }, home),
    );
    const text = (event.messages[0] as { content: [{ text: string }] }).content[0]?.text as string;
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).toContain("<vcc-brain-agent-guidance>");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("applies the default entry to agents without one", async () => {
  core.loadMemorySnapshot.mockResolvedValue({});
  core.renderPreamble.mockReturnValue({ loaded: true, content: "preamble" });
  const home = await agentTestHome({ default: { guidance: "Shared note." } });
  try {
    const extension = await createExtension();
    const event = await extension.context({ messages: [] }, agentTestContext(null, home));
    expect(event.messages[0]).toMatchObject({
      content: [
        {
          text: "preamble\n\n<vcc-brain-agent-guidance>\nShared note.\n</vcc-brain-agent-guidance>",
        },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
