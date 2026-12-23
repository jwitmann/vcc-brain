import type { Context } from "@opencode/plugin/promise/plugin";
import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

const { emitToast, loadMemorySnapshot, loadPreamble } = vi.hoisted(() => ({
  emitToast: vi.fn(() => Promise.resolve()),
  loadMemorySnapshot: vi.fn(() =>
    Promise.resolve({
      user: { ok: true as const, value: { exists: true } },
      private: { ok: true as const, value: { exists: false } },
      shared: { ok: false as const, error: { message: "failed" } },
    }),
  ),
  loadPreamble: vi.fn(() =>
    Promise.resolve({ ok: true as const, value: { content: "operator preamble", loaded: true } }),
  ),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({ loadMemorySnapshot }));
vi.mock("../src/preamble.ts", () => ({
  loadPreamble,
  evictPreambleCache: (cache: Map<string, unknown>, sessionID: string) => {
    for (const key of cache.keys()) {
      if (key === sessionID || key.startsWith(`${sessionID}:`)) {
        cache.delete(key);
      }
    }
  },
}));
vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    access: memoryFileSystem.promises.access,
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
    readdir: memoryFileSystem.promises.readdir,
    stat: memoryFileSystem.promises.stat,
    unlink: memoryFileSystem.promises.unlink,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

import VccBrainPlugin, { forwardCompactionRequest } from "../src/index.ts";

beforeEach(() => {
  vol.reset();
});

test("registers commands and injects the preamble through the context hook", async () => {
  const addCommand = vi.fn();
  const commandTransform = vi.fn(async callback => callback({ add: addCommand }));
  const sessionHook = vi.fn();
  let statusHandler: ((input: unknown) => Promise<unknown>) | undefined;
  const context = {
    location: { directory: "/project" },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: commandTransform,
    },
    rpc: {
      register: vi.fn((_definition, handlers) => {
        statusHandler = handlers.status;
        return Promise.resolve({ events: { emit: emitToast } });
      }),
    },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);

  expect(commandTransform).toHaveBeenCalledOnce();
  expect(addCommand.mock.calls.map(([command]) => command.name)).toEqual([
    "vcc-brain:user-init",
    "vcc-brain:project-init",
    "vcc-brain:index",
  ]);
  expect(sessionHook).toHaveBeenCalledWith("context", expect.any(Function));
  const hook = sessionHook.mock.calls[0]?.[1];
  const event = { sessionID: "session-one", system: [] };
  await hook(event);
  expect(event.system).toEqual([{ type: "text", text: "operator preamble" }]);
  expect(loadPreamble).toHaveBeenCalledWith(
    expect.objectContaining({ sessionID: "session-one", projectDirectory: "/project" }),
  );
  await expect(statusHandler?.({ refresh: false })).resolves.toEqual({
    detail: "Local Build",
    user: "loaded",
    private: "uninitialized",
    shared: "error",
  });
});

test("skips preamble injection for an agent that opts out of memory context", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { agents: { build: { memoryContext: false } } } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1];
  const event = { sessionID: "ses-agent-optout", agent: "build", system: [] };
  await hook(event);
  expect(event.system).toEqual([]);
});

test("injects only guidance for an agent that opts out of memory context", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: {
      "vcc-brain": { agents: { build: { memoryContext: false, guidance: "Build brief." } } },
    },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1];
  const event = { sessionID: "ses-agent-guidance-only", agent: "build", system: [] };
  await hook(event);
  expect(event.system).toEqual([
    { type: "text", text: "<vcc-brain-agent-guidance>\nBuild brief.\n</vcc-brain-agent-guidance>" },
  ]);
});

test("applies the default entry to agents without one", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { agents: { default: { guidance: "Shared note." } } } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1];
  const event = { sessionID: "ses-agent-default", agent: "ghost", system: [] };
  await hook(event);
  expect(event.system).toEqual([
    {
      type: "text",
      text: "operator preamble\n\n<vcc-brain-agent-guidance>\nShared note.\n</vcc-brain-agent-guidance>",
    },
  ]);
});

test("scrubs secrets in agent guidance before injection", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: {
      "vcc-brain": {
        agents: { build: { memoryContext: false, guidance: 'key AWS_KEY="AKIAIOSFODNN7EXAMPLE"' } },
      },
    },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1];
  const event = { sessionID: "ses-agent-guidance-secret", agent: "build", system: [] };
  await hook(event);
  const text = (event.system[0] as { text: string }).text;
  expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(text).toContain("<vcc-brain-agent-guidance>");
});

test("emits one recovery toast for a failed session", async () => {
  loadPreamble.mockResolvedValue({
    ok: true,
    value: { content: "diagnostic preamble", loaded: false },
  });
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1];
  await hook({ sessionID: "failed-session", system: [] });
  await hook({ sessionID: "failed-session", system: [] });

  expect(emitToast).toHaveBeenCalledTimes(1);
  expect(emitToast).toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain Error", variant: "error" }),
  );
});

function enabledContext(contextManagement: Record<string, unknown>) {
  async function* emptyStream(): AsyncGenerator<never> {
    // No events.
  }
  const sessionHook = vi.fn();
  const subscribe = vi.fn(() => emptyStream());
  const toolTransform = vi.fn(async callback => callback({ namespace: vi.fn(), add: vi.fn() }));
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { contextManagement } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
    event: { subscribe },
    model: { list: vi.fn(async () => ({ data: [] })) },
    tool: { transform: toolTransform },
  } as unknown as Context;
  return { context, sessionHook, subscribe, toolTransform };
}

test("registers context management hooks and tools when enabled", async () => {
  const { context, sessionHook, subscribe, toolTransform } = enabledContext({ enabled: true });

  await VccBrainPlugin.setup(context);

  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual([
    "context",
    "context",
    "compaction",
  ]);
  expect(subscribe).toHaveBeenCalled();
  // Five context-management tool transforms: read_omitted, prune, anchor,
  // search-sessions, recall-session (no per-session checkpoint recall/search).
  expect(toolTransform).toHaveBeenCalledTimes(5);
});

test("stays inert when disabled", async () => {
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);

  expect(sessionHook).toHaveBeenCalledOnce();
  expect(sessionHook).toHaveBeenCalledWith("context", expect.any(Function));
});

test("toasts on invalid context management options", async () => {
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { contextManagement: { enabled: "yes" } } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;
  emitToast.mockClear();

  await VccBrainPlugin.setup(context);

  expect(sessionHook).toHaveBeenCalledOnce();
  expect(emitToast).toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain Error", variant: "error" }),
  );
});

test("a stale mode key is ignored and context management stays on", async () => {
  const { context, sessionHook, subscribe, toolTransform } = enabledContext({
    enabled: true,
    mode: "sometimes",
  });
  emitToast.mockClear();

  await VccBrainPlugin.setup(context);

  // Unknown key ignored: backstop stack registers, no error toast.
  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual([
    "context",
    "context",
    "compaction",
  ]);
  expect(subscribe).toHaveBeenCalled();
  // Five context-management tool transforms: read_omitted, prune, anchor,
  // search-sessions, recall-session (no per-session checkpoint recall/search).
  expect(toolTransform).toHaveBeenCalledTimes(5);
  expect(emitToast).not.toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain Error", variant: "error" }),
  );
});

test("trims only when the Brain is initialized", async () => {
  const big = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ".repeat(500);
  const readMessages = () => {
    const callID = "toolu_1";
    return [
      { role: "user", content: [{ type: "text", text: "read it" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: callID, name: "read", input: { filePath: "/x" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: callID,
            name: "read",
            result: { type: "text", value: big },
          },
        ],
      },
    ];
  };
  const resultValue = (event: { messages: { content: { result: unknown | null }[] }[] }) => {
    const part = event.messages[2]?.content[0] as { result: { value: string } };
    return part.result.value;
  };
  async function drive(initialized: boolean) {
    loadPreamble.mockResolvedValue({
      ok: true as const,
      value: { content: "operator preamble", loaded: true, initialized },
    });
    const { context, sessionHook } = enabledContext({
      enabled: true,
      hardCapTokens: 2000,
      keepRecentTurns: 0,
    });
    await VccBrainPlugin.setup(context);
    const [preambleHook, trimHook] = sessionHook.mock.calls.map(([, hook]) => hook) as [
      (event: unknown) => Promise<void>,
      (event: unknown) => Promise<void>,
    ];
    await preambleHook({ sessionID: "ses-gate", system: [] });
    const event = {
      sessionID: "ses-gate",
      model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
      system: [],
      messages: readMessages(),
      options: {},
      tools: {},
    };
    await trimHook(event);
    return event;
  }

  const trimmed = await drive(true);
  expect(resultValue(trimmed)).toContain("<tool-output-omission-notice>");

  const refused = await drive(false);
  expect(resultValue(refused)).toBe(big);
});

test("teardown marks the old setup stale and the new setup still enforces", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });

  const first = enabledContext({ enabled: true });
  const cleanup = (await VccBrainPlugin.setup(first.context)) as unknown as
    | (() => void)
    | undefined;
  expect(typeof cleanup).toBe("function");

  const second = enabledContext({ enabled: true });
  await VccBrainPlugin.setup(second.context);

  // Old preamble hook is stale: it must not inject a second preamble.
  const oldPreamble = first.sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    system: unknown[];
  }) => Promise<void>;
  const staleEvent = { sessionID: "ses-stale-probe", system: [] as unknown[] };
  await oldPreamble(staleEvent);
  expect(staleEvent.system).toEqual([]);

  // New preamble hook is live.
  const livePreamble = second.sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    system: unknown[];
  }) => Promise<void>;
  const liveEvent = { sessionID: "ses-stale-probe", system: [] as unknown[] };
  await livePreamble(liveEvent);
  expect(liveEvent.system).toEqual([{ type: "text", text: "operator preamble" }]);

  (cleanup as () => void)?.();
});

test("registers step tracking without enforcement hooks when only refresh is on", async () => {
  async function* emptyStream(): AsyncGenerator<never> {
    // No events.
  }
  const sessionHook = vi.fn();
  const subscribe = vi.fn(() => emptyStream());
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { preambleRefresh: { enabled: true } } },
    command: {
      list: () => Promise.resolve({ data: [], location: "/project" }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
    event: { subscribe },
    model: { list: vi.fn(async () => ({ data: [] })) },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);

  // Preamble hook only; no trim, compaction, completion, or tool wiring.
  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual(["context"]);
  expect(subscribe).toHaveBeenCalledOnce();
});

test("refreshes the preamble end to end when the Brain changes cold", async () => {
  loadPreamble.mockResolvedValue({
    ok: true as const,
    value: { content: "operator preamble", loaded: true, initialized: true },
  });
  loadPreamble.mockClear();
  async function* emptyStream(): AsyncGenerator<never> {
    // No events: no finished step yet counts as cold.
  }
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { preambleRefresh: { enabled: true } } },
    command: {
      list: () => Promise.resolve({ data: [], location: "/project" }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
    event: { subscribe: vi.fn(() => emptyStream()) },
    model: { list: vi.fn(async () => ({ data: [] })) },
  } as unknown as Context;
  await VccBrainPlugin.setup(context);

  const hook = sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    system: unknown[];
    messages: unknown[];
  }) => Promise<void>;
  // Above the refresh floor so only the fingerprint gates the refresh.
  const bulky = [{ type: "text", text: "lorem ipsum dolor sit amet ".repeat(2000) }];
  await hook({
    sessionID: "ses-refresh-e2e",
    system: [],
    messages: [{ role: "user", content: bulky }],
  });
  expect(loadPreamble).toHaveBeenCalledTimes(1);

  fs.mkdirSync("/project/.vcc-brain", { recursive: true });
  fs.writeFileSync("/project/.vcc-brain/vcc-brain.md", "# changed");

  const event = {
    sessionID: "ses-refresh-e2e",
    system: [] as unknown[],
    messages: [{ role: "user", content: bulky }],
  };
  await hook(event);

  // Initial load, cached re-load, then the refresh re-render.
  expect(loadPreamble).toHaveBeenCalledTimes(3);
  expect(event.system).toEqual([{ type: "text", text: "operator preamble" }]);
  const { readReceipts } = await import("@jwitmann/vcc-brain-core/context/receipts");
  const { resolveStateDirectory } = await import("@jwitmann/vcc-brain-core/memory/roots");
  const { join } = await import("node:path");
  const { homedir } = await import("node:os");
  const receipts = await readReceipts(
    join(resolveStateDirectory(homedir()), "context-log"),
    "ses-refresh-e2e",
  );
  expect(receipts.ok ? receipts.value : null).toMatchObject([
    { kind: "refresh", reason: "brain-changed" },
  ]);
});

function engineAwareContext(tools: readonly unknown[], plugins: readonly unknown[]) {
  async function* emptyStream(): AsyncGenerator<never> {
    // No events.
  }
  const added: string[] = [];
  const sessionHook = vi.fn();
  const subscribe = vi.fn(() => emptyStream());
  const toolTransform = vi.fn(async callback =>
    callback({
      namespace: vi.fn(),
      add: (tool: { name: string }) => {
        added.push(tool.name);
      },
    }),
  );
  const context = {
    location: { directory: "/project" },
    options: { "vcc-brain": { contextManagement: { enabled: true } } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: "/project" } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
    event: { subscribe },
    model: { list: vi.fn(async () => ({ data: [] })) },
    tool: { transform: toolTransform, list: () => Promise.resolve([...tools]) },
    plugin: {
      list: () => Promise.resolve({ location: { directory: "/project" }, data: [...plugins] }),
    },
  } as unknown as Context;
  return { context, sessionHook, toolTransform, subscribe, added };
}

test("stands down shaping at setup when an external engine is already listed", async () => {
  const { context, sessionHook, subscribe, added } = engineAwareContext(
    [],
    [{ id: "opencode-vcc-compaction", source: { type: "local", path: "/x/opencode-vcc-port" } }],
  );
  emitToast.mockClear();

  await VccBrainPlugin.setup(context);

  // Enforcement stays registered: preamble + trim/request hooks and the
  // (inert while stood down) compaction hook. Only shaping yields.
  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual([
    "context",
    "context",
    "compaction",
  ]);
  // The completion trigger loop starts: task-complete compaction stays on.
  expect(subscribe).toHaveBeenCalled();
  // Trim support and cross-session recall stay; compaction/anchor yield.
  expect(added).toContain("vcc-brain-read_omitted");
  expect(added).toContain("vcc-brain-prune");
  expect(added).toContain("vcc-brain-search-sessions");
  expect(added).toContain("vcc-brain-recall-session");
  expect(added).not.toContain("vcc-brain-recall");
  expect(added).not.toContain("vcc-brain-search");
  expect(added).not.toContain("vcc-brain-anchor");
  expect(emitToast).toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain", variant: "warning" }),
  );
});

test("stands down shaping on first activity when the engine loads late", async () => {
  const tools: unknown[] = [];
  const { context, sessionHook, toolTransform } = engineAwareContext(tools, []);
  await VccBrainPlugin.setup(context);
  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual([
    "context",
    "context",
    "compaction",
  ]);

  // The engine loads after our setup: visible on first session activity.
  tools.push({ name: "vcc-recall", description: "external recall" });
  const removed: string[] = [];
  toolTransform.mockImplementation(async callback =>
    callback({ namespace: vi.fn(), add: vi.fn(), remove: (id: string) => removed.push(id) }),
  );
  emitToast.mockClear();
  const preambleHook = sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    system: unknown[];
  }) => Promise<void>;
  await preambleHook({ sessionID: "ses-late", system: [] });

  // Only the backstop anchor tool is removed on deferred stand-down:
  // trim support, read_omitted/prune, cross-session recall, and
  // task-complete compaction requests keep working with the engine present.
  expect(removed).toEqual(["vcc-brain-anchor"]);
  expect(emitToast).toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain", variant: "warning" }),
  );

  // One-shot: later activity neither re-removes nor re-toasts.
  emitToast.mockClear();
  removed.length = 0;
  await preambleHook({ sessionID: "ses-late", system: [] });
  expect(removed).toEqual([]);
  expect(emitToast).not.toHaveBeenCalled();
});

test("a stale mode key is ignored: a listed engine still stands down shaping at setup", async () => {
  // No mode key exists: detection alone governs ownership, so a listed
  // engine stands shaping down — a stale mode key changes nothing. Trim and
  // compactOnComplete request support stay registered either way.
  const { context, sessionHook, subscribe, added } = engineAwareContext(
    [{ name: "vcc-recall", description: "external recall" }],
    [
      {
        id: "opencode-vcc-compaction",
        source: { type: "package", target: "opencode-vcc-compaction@1.1.0" },
      },
    ],
  );
  (context.options as { "vcc-brain": { contextManagement: Record<string, unknown> } })[
    "vcc-brain"
  ].contextManagement = { enabled: true, mode: "vcc" };
  emitToast.mockClear();

  await VccBrainPlugin.setup(context);

  expect(sessionHook.mock.calls.map(([name]) => name)).toEqual([
    "context",
    "context",
    "compaction",
  ]);
  expect(subscribe).toHaveBeenCalled();
  expect(added).toContain("vcc-brain-read_omitted");
  expect(added).toContain("vcc-brain-prune");
  expect(added).not.toContain("vcc-brain-recall");
  expect(added).not.toContain("vcc-brain-search");
  expect(added).not.toContain("vcc-brain-anchor");
  expect(emitToast).toHaveBeenCalledWith(
    "toast",
    expect.objectContaining({ title: "VCC Brain", variant: "warning" }),
  );
});

test("forwardCompactionRequest yields pressure scheduling but keeps task-complete relief", () => {
  // Sole provider: everything forwards.
  expect(forwardCompactionRequest(true, "ratio")).toBe(true);
  expect(forwardCompactionRequest(true, "hard-cap")).toBe(true);
  expect(forwardCompactionRequest(true, "task-complete")).toBe(true);
  // Stood down: the owning engine schedules pressure; we still drive
  // task-complete relief so an idle engine never leaves the session stuck.
  expect(forwardCompactionRequest(false, "ratio")).toBe(false);
  expect(forwardCompactionRequest(false, "hard-cap")).toBe(false);
  expect(forwardCompactionRequest(false, "task-complete")).toBe(true);
});

test("sole provider registers anchor backstop and never vcc-brain-recall or vcc-brain-search", async () => {
  const { context, added } = engineAwareContext([], []);
  await VccBrainPlugin.setup(context);

  expect(added).toContain("vcc-brain-anchor");
  expect(added).toContain("vcc-brain-read_omitted");
  expect(added).toContain("vcc-brain-prune");
  expect(added).toContain("vcc-brain-search-sessions");
  expect(added).toContain("vcc-brain-recall-session");
  expect(added).not.toContain("vcc-brain-recall");
  expect(added).not.toContain("vcc-brain-search");
});
