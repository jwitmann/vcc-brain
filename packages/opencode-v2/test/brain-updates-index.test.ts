import type { Context } from "@opencode/plugin/promise/plugin";
import { fs, vol } from "memfs";
import { homedir } from "node:os";
import { beforeEach, expect, test, vi } from "vitest";

const { emitToast, loadMemorySnapshot, loadPreamble } = vi.hoisted(() => ({
  emitToast: vi.fn(() => Promise.resolve()),
  loadMemorySnapshot: vi.fn(() =>
    Promise.resolve({
      user: { ok: true as const, value: { exists: true } },
      private: { ok: true as const, value: { exists: false } },
      shared: { ok: true as const, value: { exists: true } },
    }),
  ),
  loadPreamble: vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      value: { content: "operator preamble", loaded: true, initialized: true },
    }),
  ),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({ loadMemorySnapshot }));
vi.mock("../src/preamble.ts", () => ({ loadPreamble }));
vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    access: memoryFileSystem.promises.access,
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
    readdir: memoryFileSystem.promises.readdir,
    stat: memoryFileSystem.promises.stat,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

import VccBrainPlugin from "../src/index.ts";
import type { RequestMessage } from "@jwitmann/vcc-brain-core/context/tokens";

beforeEach(() => {
  vol.reset();
});

const PROJECT = "/project";
const HOME = homedir();

function seedBrain(): void {
  for (const root of [
    `${PROJECT}/.vcc-brain`,
    `${PROJECT}/.vcc-brain-shared`,
    `${HOME}/.vcc-brain/user`,
  ]) {
    fs.mkdirSync(`${root}/index`, { recursive: true });
    fs.writeFileSync(`${root}/vcc-brain.md`, `# ops ${root}`);
    fs.writeFileSync(`${root}/catalog.md`, `# catalog ${root}`);
    if (!root.endsWith("user")) {
      fs.writeFileSync(`${root}/index/index.md`, `# index ${root}`);
    }
  }
}

const SESSION = `ses_brain_updates_index_${Date.now()}`;

function completedMessages(count: number): RequestMessage[] {
  const calls: unknown[] = [];
  const results: unknown[] = [];
  for (let index = 0; index < count; index++) {
    const id = `toolu_index_${index}`;
    calls.push({ type: "tool-call", id, name: "read", input: { filePath: `/${id}` } });
    results.push({
      type: "tool-result",
      id,
      name: "read",
      result: { type: "text", value: id },
    });
  }
  return [
    { role: "assistant", content: calls },
    { role: "tool", content: results },
  ];
}

test("wires the enabled Brain-update threshold through the preamble hook", async () => {
  seedBrain();
  const sessionHook = vi.fn();
  const context = {
    location: { directory: PROJECT },
    options: { "vcc-brain": { brainUpdates: { enabled: true, toolCallThreshold: 25 } } },
    command: {
      list: () => Promise.resolve({ data: [], location: { directory: PROJECT } }),
      transform: vi.fn(),
    },
    rpc: { register: vi.fn(() => Promise.resolve({ events: { emit: emitToast } })) },
    session: { hook: sessionHook },
  } as unknown as Context;

  await VccBrainPlugin.setup(context);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    system: { type: string; text: string }[];
    messages: unknown[];
  }) => Promise<void>;

  const seeded = {
    sessionID: SESSION,
    system: [],
    messages: completedMessages(0),
  };
  await hook(seeded);
  expect(seeded.system).toEqual([{ type: "text", text: "operator preamble" }]);

  const reminded = {
    sessionID: SESSION,
    system: [],
    messages: completedMessages(25),
  };
  await hook(reminded);
  expect(reminded.system[0]?.text).toContain("<vcc-brain-brain-update-reminder>");
});

test("does not append the brain-update reminder for an agent that opts out of maintenance", async () => {
  seedBrain();
  const sessionHook = vi.fn();
  const context = {
    location: { directory: "/project" },
    options: {
      "vcc-brain": {
        brainUpdates: { enabled: true, toolCallThreshold: 25 },
        agents: { reviewer: { maintenance: false } },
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
  const hook = sessionHook.mock.calls[0]?.[1] as (event: {
    sessionID: string;
    agent: string;
    system: { type: string; text: string }[];
    messages: unknown[];
  }) => Promise<void>;

  const event = {
    sessionID: SESSION,
    agent: "reviewer",
    system: [],
    messages: completedMessages(25),
  };
  await hook(event);
  expect(event.system[0]?.text).toEqual("operator preamble");
});
