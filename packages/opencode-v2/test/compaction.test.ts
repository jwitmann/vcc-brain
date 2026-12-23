import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";
import { stageAnchor } from "../src/anchor.ts";
import { DEFAULT_BRAIN_PATHS, registerCompactionHook } from "../src/compaction.ts";
import type { ContextManagementConfig } from "../src/context-config.ts";
import { createContextRuntime, sessionRuntime } from "../src/runtime.ts";

const hoistBackoffClear = vi.hoisted(() => ({ armed: false, cleared: false }));

vi.mock("@jwitmann/vcc-brain-core/context/failure-backoff", async importOriginal => {
  const actual =
    await importOriginal<typeof import("@jwitmann/vcc-brain-core/context/failure-backoff")>();
  return {
    ...actual,
    failureBackoffClear: async (...args: Parameters<typeof actual.failureBackoffClear>) => {
      const result = await actual.failureBackoffClear(...args);
      if (hoistBackoffClear.armed) {
        hoistBackoffClear.cleared = true;
      }
      return result;
    },
  };
});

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

const SESSION = "ses_test";
const STATE = "/home/.vcc-brain/state";

const CONFIG: ContextManagementConfig = {
  enabled: true,
  ratio: 0.8,
  hardCapTokens: 250000,
  keepRecentTurns: 3,
  compactOnComplete: true,
  compactFloorTokens: 32000,
  omissionRetentionDays: 30,
  omissionMaxBytes: 32 * 1024 * 1024,
  omissionMaxPayloads: 2000,
};

function hookFake() {
  const sessionHook = vi.fn();
  const context = { session: { hook: sessionHook } };
  return { context: context as never, sessionHook };
}

function compactionEvent(messageCount: number): TestEvent {
  const messages = Array.from({ length: messageCount }, (_, index) => ({
    role: "assistant",
    content: [{ type: "text", text: `older history ${index}` }],
  }));
  return makeEvent(messages);
}

type TestMessage = {
  readonly id?: string;
  readonly role: string;
  readonly content: readonly unknown[];
  readonly toolCallId?: string;
};

function makeEvent(messages: readonly TestMessage[]): TestEvent {
  return {
    sessionID: SESSION,
    model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
    system: [{ type: "text", text: "summarize" }],
    messages: [...messages],
    options: {},
    tools: {},
    agent: "build",
    result: null,
  };
}

function largeIdEvent(): TestEvent {
  const messages: TestMessage[] = [];
  for (let index = 0; index < 10; index += 1) {
    messages.push({
      id: `a${index}`,
      role: "assistant",
      content: [
        {
          type: "tool-call",
          id: `c${index}`,
          name: "read",
          input: JSON.stringify({ file_path: "f.js" }),
        },
      ],
    });
    messages.push({
      id: `b${index}`,
      role: "tool",
      toolCallId: `c${index}`,
      content: [
        {
          type: "tool-result",
          id: `c${index}`,
          result: { type: "text", value: `output line ${index} `.repeat(500) },
        },
      ],
    });
  }
  messages.push({ id: "tail1", role: "user", content: [{ type: "text", text: "continue" }] });
  for (let index = 0; index < 5; index += 1) {
    messages.push({
      id: `t${index}`,
      role: "user",
      content: [{ type: "text", text: `tail ${index}` }],
    });
  }
  return makeEvent(messages);
}

type TestEvent = {
  sessionID: string;
  model: { id: string; providerID: string };
  system: { type: string; text: string }[];
  messages: TestMessage[];
  options: Record<string, never>;
  tools: Record<string, never>;
  agent: string;
  result: { summary: string; metadata?: { keepID?: string } } | null;
};

const DEPS = {
  config: CONFIG,
  redactPolicy: DEFAULT_REDACT_POLICY,
  stateDirectory: STATE,
  brainPaths: DEFAULT_BRAIN_PATHS,
  isBrainAvailable: () => true,
  reportReceiptFailure: () => undefined,
  refreshEnabled: false,
  onAnchorWritten: null,
};

beforeEach(() => {
  vol.reset();
  hoistBackoffClear.armed = false;
  hoistBackoffClear.cleared = false;
});

test("shapes the request and leaves messages intact", async () => {
  const { context, sessionHook } = hookFake();
  registerCompactionHook(context, DEPS, createContextRuntime());
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const event = compactionEvent(3);
  await hook(event);

  // Brain-referencing instructions land on the system prompt; nothing is
  // removed or summarized by the hook itself.
  expect(event.system).toHaveLength(2);
  const instructions = event.system[1]?.text ?? "";
  expect(instructions).toContain("~/.vcc-brain/user");
  expect(instructions).toContain("vcc-brain-read_omitted");
  expect(event.messages).toHaveLength(3);
  expect(event.result).toBeNull();

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "compact",
    trigger: "manual",
    engine: "shaped",
  });
});

test("never overrides result on large shrinkable requests, always shapes prompt and shaped receipt, and writes zero snapshots", async () => {
  const { context, sessionHook } = hookFake();
  registerCompactionHook(context, DEPS, createContextRuntime());
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const event = largeIdEvent();
  await hook(event);

  // Large shrinkable span with keepID still goes to the host summarizer:
  // Brain pushes <compaction-instructions> and never sets event.result.
  expect(event.result).toBeNull();
  expect(event.system).toHaveLength(2);
  const instructions = event.system[1]?.text ?? "";
  expect(instructions).toContain("<compaction-instructions>");
  expect(instructions).toContain("~/.vcc-brain/user");
  expect(instructions).toContain("vcc-brain-read_omitted");
  expect(instructions).not.toMatch(/vcc-brain-recall(?!-session)/);
  expect(instructions).not.toMatch(/vcc-brain-search(?!-sessions)/);
  expect(instructions).not.toContain("vcc_recall");
  expect(event.messages).toHaveLength(26);

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "compact",
    trigger: "manual",
    engine: "shaped",
    summaryTokens: null,
  });
  expect(fs.existsSync(`${STATE}/context-snapshot`)).toBe(false);

  // Second compaction also shapes and writes no snapshot directory/files.
  await hook(largeIdEvent());
  const second = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(second.ok && second.value).toHaveLength(2);
  expect(fs.existsSync(`${STATE}/context-snapshot`)).toBe(false);
});

test("shapes prompt for messages without ids and for tiny requests alike", async () => {
  const { context, sessionHook } = hookFake();
  registerCompactionHook(context, DEPS, createContextRuntime());
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const noIds = Array.from({ length: 10 }, (_, index) => ({
    role: "user",
    content: [{ type: "text", text: `older history ${index} `.repeat(60) }],
  }));
  const first = makeEvent(noIds);
  await hook(first);
  expect(first.result).toBeNull();
  expect(first.system).toHaveLength(2);
  expect(first.system[1]?.text ?? "").toContain("<compaction-instructions>");

  const tiny = makeEvent([{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }]);
  await hook(tiny);
  expect(tiny.result).toBeNull();
  expect(tiny.system).toHaveLength(2);

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(2);
  if (receipts.ok) {
    for (const receipt of receipts.value) {
      expect(receipt).toMatchObject({ kind: "compact", engine: "shaped", summaryTokens: null });
    }
  }
  expect(fs.existsSync(`${STATE}/context-snapshot`)).toBe(false);
});

test("consumes a staged anchor into the shaped compaction prompt and calls onAnchorWritten", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  const onAnchorWritten = vi.fn();
  stageAnchor(runtime, SESSION, {
    task_id: "plan.md#phase-3a",
    plan_paths: ["docs/dev/context-optimization-plan.md"],
    checklist: {
      done: ["phase 1", "phase 2"],
      current: "phase 3a shaped compaction anchor",
      next: ["phase 3b"],
    },
    working_tree: null,
    mid_through: null,
  });
  registerCompactionHook(context, { ...DEPS, onAnchorWritten }, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const event = largeIdEvent();
  await hook(event);

  expect(event.result).toBeNull();
  expect(event.system).toHaveLength(2);
  const instructions = event.system[1]?.text ?? "";
  expect(instructions).toContain("<compaction-instructions>");
  expect(instructions).toContain("phase 3a shaped compaction anchor");
  expect(instructions).toContain("docs/dev/context-optimization-plan.md");
  expect(onAnchorWritten).toHaveBeenCalledWith(SESSION);
  expect(runtime.pendingAnchors.has(SESSION)).toBe(false);
  expect(fs.existsSync(`${STATE}/context-snapshot`)).toBe(false);

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "compact",
    trigger: "manual",
    engine: "shaped",
    summaryTokens: null,
  });
});

test("labels the receipt with the recorded request cause", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  runtime.pendingCauses.set(SESSION, { cause: "task-complete", at: Date.now() });
  registerCompactionHook(context, DEPS, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  await hook(compactionEvent(1));

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "compact",
    trigger: "task-complete",
  });
  // Consumed once: a later host-initiated compaction is labeled manual.
  expect(runtime.pendingCauses.has(SESSION)).toBe(false);
});

test("labels a stale recorded cause manual instead of reusing it", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  runtime.pendingCauses.set(SESSION, { cause: "task-complete", at: 0 });
  registerCompactionHook(context, DEPS, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  await hook(compactionEvent(1));

  // A requested-but-never-executed compaction must not label a far-future
  // host-initiated compaction with its stale trigger.
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "compact",
    trigger: "manual",
  });
  expect(runtime.pendingCauses.has(SESSION)).toBe(false);
});

test("clears the failure backoff when a compaction attempt runs", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  sessionRuntime(runtime, SESSION).lastCompactionFailure = { at: Date.now(), estimate: 100000 };
  registerCompactionHook(context, DEPS, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  await hook(compactionEvent(1));

  // The attempt was honored: a later failure re-arms the backoff from scratch.
  expect(sessionRuntime(runtime, SESSION).lastCompactionFailure).toBeNull();
});

test("leaves the request alone and refuses when the Brain is unavailable", async () => {
  const { context, sessionHook } = hookFake();
  registerCompactionHook(
    context,
    { ...DEPS, isBrainAvailable: () => false },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const event = compactionEvent(4);
  await hook(event);

  expect(event.result).toBeNull();
  expect(event.system).toHaveLength(1);
  expect(event.messages).toHaveLength(4);
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "refusal",
    reason: "brain-unavailable",
  });
});

test("arms a post-compaction preamble refresh when refresh is enabled", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  registerCompactionHook(context, { ...DEPS, refreshEnabled: true }, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  await hook(compactionEvent(1));

  expect(sessionRuntime(runtime, SESSION).preambleRefreshPending).toBe(true);
});

test("leaves the refresh flag alone when refresh is disabled", async () => {
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  registerCompactionHook(context, DEPS, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  await hook(compactionEvent(1));

  expect(sessionRuntime(runtime, SESSION).preambleRefreshPending).toBe(false);
});

test("compaction generation superseded during failureBackoffClear leaves newer pendingCauses and refresh flags alone", async () => {
  const runtime = createContextRuntime();
  const freshSessionHook = vi.fn();
  registerCompactionHook(
    { session: { hook: freshSessionHook } } as never,
    {
      ...DEPS,
      refreshEnabled: true,
      isCurrent: () => !hoistBackoffClear.cleared,
    },
    runtime,
  );
  const hook = freshSessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  runtime.pendingCauses.set(SESSION, { cause: "ratio", at: Date.now() });
  const session = sessionRuntime(runtime, SESSION);
  session.preambleRefreshPending = false;
  hoistBackoffClear.armed = true;

  await hook({
    sessionID: SESSION,
    model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
    system: [{ type: "text", text: "summarize" }],
    messages: [{ role: "user", content: [{ type: "text", text: "history line" }] }],
    options: {},
    tools: {},
    agent: "build",
    result: null,
  });

  expect(hoistBackoffClear.cleared).toBe(true);
  expect(session.preambleRefreshPending).toBe(false);
  expect(runtime.pendingCauses.get(SESSION)?.cause).toBe("ratio");
  expect(fs.existsSync(`${STATE}/context-log/${SESSION}.log`)).toBe(false);
});

test("scrubs secret-shaped free text inside staged anchor before building compaction instructions", async () => {
  const secret = `ghp_${"d".repeat(36)}`;
  const { context, sessionHook } = hookFake();
  const runtime = createContextRuntime();
  stageAnchor(runtime, SESSION, {
    task_id: "rotate leaked token",
    plan_paths: [],
    checklist: {
      done: [],
      current: `rotate ${secret} before deploy`,
      next: ["verify"],
    },
    working_tree: null,
    mid_through: null,
  });
  registerCompactionHook(context, DEPS, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: TestEvent) => Promise<void>;

  const event = largeIdEvent();
  await hook(event);

  expect(event.result).toBeNull();
  expect(event.system).toHaveLength(2);
  const instructions = event.system[1]?.text ?? "";
  expect(instructions).toContain("<task-anchor>");
  expect(instructions).not.toContain(secret);
  expect(instructions).toContain("rotate");
});
