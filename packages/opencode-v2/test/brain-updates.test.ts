import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import type { RequestMessage } from "@jwitmann/vcc-brain-core/context/tokens";
import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

import { createContextRuntime, sessionRuntime } from "../src/runtime.ts";
import { maybeAppendBrainUpdateReminder } from "../src/brain-updates.ts";

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readdir: memoryFileSystem.promises.readdir,
    readFile: memoryFileSystem.promises.readFile,
    stat: memoryFileSystem.promises.stat,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

const SESSION = "ses_test";
const PROJECT = "/project";
const HOME = "/home/user";
const STATE = "/state";

function seedBrain(): void {
  for (const root of [`${PROJECT}/.vcc-brain`, `${PROJECT}/.vcc-brain-shared`]) {
    fs.mkdirSync(`${root}/index`, { recursive: true });
    fs.writeFileSync(`${root}/vcc-brain.md`, `# ops ${root}`);
    fs.writeFileSync(`${root}/catalog.md`, `# catalog ${root}`);
    fs.writeFileSync(`${root}/index/index.md`, `# index ${root}`);
  }
  fs.mkdirSync(`${HOME}/.vcc-brain/user`, { recursive: true });
  fs.writeFileSync(`${HOME}/.vcc-brain/user/vcc-brain.md`, "# user ops");
  fs.writeFileSync(`${HOME}/.vcc-brain/user/catalog.md`, "# user catalog");
}

function completedMessages(count: number): RequestMessage[] {
  const calls: unknown[] = [];
  const results: unknown[] = [];
  for (let index = 0; index < count; index++) {
    const id = `toolu_${index}`;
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

// Rewrites the catalog with a forced mtime bump: fingerprints read mtime at
// millisecond granularity, so a same-tick rewrite would leave the
// fingerprint unmoved and the reset-asserting test would (incorrectly for
// its purpose) see a threshold crossing instead of a quiet reset.
function rewriteCatalog(text: string): void {
  const path = `${PROJECT}/.vcc-brain/catalog.md`;
  fs.writeFileSync(path, text);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(path, later, later);
}

function deps(overrides: Record<string, unknown> = {}) {
  return {
    config: { enabled: true, toolCallThreshold: 25 },
    redactPolicy: DEFAULT_REDACT_POLICY,
    projectDirectory: PROJECT,
    homeDirectory: HOME,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    ...overrides,
  };
}

beforeEach(() => {
  vol.reset();
});

test("stays inert when disabled, unavailable, or stale", async () => {
  seedBrain();
  const runtime = createContextRuntime();

  for (const override of [
    { config: { enabled: false, toolCallThreshold: 25 } },
    { isBrainAvailable: () => false },
    { isCurrent: () => false },
  ]) {
    const unchanged = await maybeAppendBrainUpdateReminder(
      deps(override),
      runtime,
      SESSION,
      completedMessages(100),
      "preamble",
    );
    expect(unchanged).toBe("preamble");
  }

  expect(sessionRuntime(runtime, SESSION).brainUpdateActivity.fingerprint).toBeNull();
});

test("stays quiet when a reload lands during the fingerprint read", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  let current = true;
  const pending = maybeAppendBrainUpdateReminder(
    { ...deps(), isCurrent: () => current },
    runtime,
    SESSION,
    completedMessages(100),
    "preamble",
  );
  current = false;

  expect(await pending).toBe("preamble");
  expect(sessionRuntime(runtime, SESSION).brainUpdateActivity.fingerprint).toBeNull();
});

test("reminds once per fingerprint era", async () => {
  seedBrain();
  const runtime = createContextRuntime();

  const seeded = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(0),
    "preamble",
  );
  expect(seeded).toBe("preamble");

  const reminded = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(25),
    "preamble",
  );
  expect(reminded).toContain("<vcc-brain-brain-update-reminder>");
  expect(reminded).toContain("completed 25 tool calls without a Brain change");

  const repeated = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(40),
    "preamble",
  );
  expect(repeated).toBe("preamble");
});

test("honors a custom threshold", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const config = { enabled: true, toolCallThreshold: 40 };
  await maybeAppendBrainUpdateReminder(
    { ...deps(), config },
    runtime,
    SESSION,
    completedMessages(0),
    "preamble",
  );
  const below = await maybeAppendBrainUpdateReminder(
    { ...deps(), config },
    runtime,
    SESSION,
    completedMessages(39),
    "preamble",
  );
  expect(below).toBe("preamble");

  const reminded = await maybeAppendBrainUpdateReminder(
    { ...deps(), config },
    runtime,
    SESSION,
    completedMessages(40),
    "preamble",
  );
  expect(reminded).toContain("completed 40 tool calls without a Brain change");
});

test("a Brain change resets the baseline without reminding", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  await maybeAppendBrainUpdateReminder(deps(), runtime, SESSION, completedMessages(0), "preamble");
  await maybeAppendBrainUpdateReminder(deps(), runtime, SESSION, completedMessages(25), "preamble");

  rewriteCatalog("# changed");

  const reset = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(25),
    "preamble",
  );
  expect(reset).toBe("preamble");
  expect(sessionRuntime(runtime, SESSION).brainUpdateActivity).toMatchObject({ reminded: false });
});

test("stays quiet when the fingerprint cannot be read", async () => {
  seedBrain();
  fs.rmSync(`${PROJECT}/.vcc-brain/index`, { recursive: true });
  fs.writeFileSync(`${PROJECT}/.vcc-brain/index`, "not a directory");
  const runtime = createContextRuntime();

  const unchanged = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(100),
    "preamble",
  );

  expect(unchanged).toBe("preamble");
  expect(sessionRuntime(runtime, SESSION).brainUpdateActivity.fingerprint).toBeNull();
});

test("writes one log-only receipt when the reminder fires", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  await maybeAppendBrainUpdateReminder(deps(), runtime, SESSION, completedMessages(0), "preamble");
  const reminded = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(25),
    "preamble",
  );
  expect(reminded).toContain("<vcc-brain-brain-update-reminder>");

  const logged = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(logged.ok && logged.value).toEqual([
    {
      kind: "brain-reminder",
      at: expect.any(String),
      threshold: 25,
      completedSinceBaseline: 25,
    },
  ]);
});

test("writes no receipt when quiet", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  await maybeAppendBrainUpdateReminder(deps(), runtime, SESSION, completedMessages(0), "preamble");
  const below = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    SESSION,
    completedMessages(10),
    "preamble",
  );
  expect(below).toBe("preamble");

  const logged = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(logged.ok && logged.value).toEqual([]);
});

test("a lost receipt never fails the reminder", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    "../escape",
    completedMessages(0),
    "preamble",
  );
  // An unsafe session ID refuses the receipt write but must not block content.
  const reminded = await maybeAppendBrainUpdateReminder(
    deps(),
    runtime,
    "../escape",
    completedMessages(25),
    "preamble",
  );
  expect(reminded).toContain("<vcc-brain-brain-update-reminder>");
});
