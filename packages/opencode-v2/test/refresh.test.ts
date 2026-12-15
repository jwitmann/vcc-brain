import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import { createContextRuntime, sessionRuntime } from "../src/runtime.ts";
import { maybeRefreshPreamble } from "../src/refresh.ts";

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    access: memoryFileSystem.promises.access,
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readdir: memoryFileSystem.promises.readdir,
    readFile: memoryFileSystem.promises.readFile,
    stat: memoryFileSystem.promises.stat,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

const SESSION = "ses_test";
const STATE = "/home/.vcc-brain/state";
const PROJECT = "/project";
const HOME = "/home/user";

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

function deps(overrides: Record<string, unknown> = {}) {
  return {
    config: { enabled: true },
    redactPolicy: DEFAULT_REDACT_POLICY,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    ...overrides,
  };
}

beforeEach(() => {
  vol.reset();
});

// Above the refresh floor: the floor judges the current request.
function bulkyMessages() {
  return [
    { role: "user", content: [{ type: "text", text: "lorem ipsum dolor sit amet ".repeat(2000) }] },
  ];
}

// Rewrites the catalog with a forced mtime bump: fingerprints read mtime at
// millisecond granularity, so a same-tick rewrite would leave the
// fingerprint unmoved and the refresh would (correctly) stay quiet,
// making move-asserting tests timing-flaky.
function rewriteCatalog(text: string): void {
  const path = `${PROJECT}/.vcc-brain/catalog.md`;
  fs.writeFileSync(path, text);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(path, later, later);
}

test("stays inert when disabled", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();

  const outcome = await maybeRefreshPreamble(
    { ...deps(), config: { enabled: false } },
    runtime,
    SESSION,
    PROJECT,
    HOME,
    cache as never,
  );

  expect(outcome).toEqual({ refreshed: false, failed: false });
  expect(sessionRuntime(runtime, SESSION).preambleFingerprint).toBeNull();
});

test("first touch seeds the baseline without refreshing", async () => {
  seedBrain();
  const runtime = createContextRuntime();

  const outcome = await maybeRefreshPreamble(
    deps(),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    new Map(),
    [],
  );

  expect(outcome).toEqual({ refreshed: false, failed: false });
  expect(sessionRuntime(runtime, SESSION).preambleFingerprint).not.toBeNull();
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toEqual([]);
});

test("refreshes on Brain change with a cold cache and records a receipt", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();
  await maybeRefreshPreamble(deps(), runtime, SESSION, PROJECT, HOME, cache, bulkyMessages());

  rewriteCatalog("# catalog with FRESHMARKER");

  const outcome = await maybeRefreshPreamble(
    deps(),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    cache,
    bulkyMessages(),
  );

  expect(outcome.refreshed).toBe(true);
  expect(outcome.refreshed && outcome.content).toContain("FRESHMARKER");
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok ? receipts.value : null).toMatchObject([
    { kind: "refresh", reason: "brain-changed" },
  ]);
});

test("defers while the cache is hot and keeps the stale baseline", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();
  await maybeRefreshPreamble(deps(), runtime, SESSION, PROJECT, HOME, cache, bulkyMessages());

  fs.writeFileSync(`${PROJECT}/.vcc-brain/catalog.md`, "# changed");
  const session = sessionRuntime(runtime, SESSION);
  const baseline = session.preambleFingerprint;
  session.lastStepTokens = { input: 1, output: 1, reasoning: 0, cacheRead: 28529, cacheWrite: 0 };

  const outcome = await maybeRefreshPreamble(
    deps(),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    cache,
    bulkyMessages(),
  );

  expect(outcome).toEqual({ refreshed: false, failed: false });
  expect(sessionRuntime(runtime, SESSION).preambleFingerprint).toBe(baseline);
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toEqual([]);
});

test("defers below the estimate floor", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();
  await maybeRefreshPreamble(deps(), runtime, SESSION, PROJECT, HOME, cache, bulkyMessages());

  fs.writeFileSync(`${PROJECT}/.vcc-brain/catalog.md`, "# changed");

  const outcome = await maybeRefreshPreamble(deps(), runtime, SESSION, PROJECT, HOME, cache, [
    { role: "user", content: [{ type: "text", text: "tiny" }] },
  ]);

  expect(outcome).toEqual({ refreshed: false, failed: false });
});

test("post-compaction pending bypasses the floor but not freshness", async () => {
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();
  await maybeRefreshPreamble(deps(), runtime, SESSION, PROJECT, HOME, cache, bulkyMessages());

  const session = sessionRuntime(runtime, SESSION);
  session.preambleRefreshPending = true;

  const unchanged = await maybeRefreshPreamble(
    deps(),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    cache,
    bulkyMessages(),
  );
  expect(unchanged).toEqual({ refreshed: false, failed: false });
  expect(sessionRuntime(runtime, SESSION).preambleRefreshPending).toBe(false);

  rewriteCatalog("# changed after compact");
  sessionRuntime(runtime, SESSION).preambleRefreshPending = true;
  const outcome = await maybeRefreshPreamble(
    deps(),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    cache,
    bulkyMessages(),
  );

  expect(outcome.refreshed).toBe(true);
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok ? receipts.value : null).toMatchObject([
    { kind: "refresh", reason: "post-compaction" },
  ]);
});

test("stays quiet without the Brain and when stale", async () => {
  seedBrain();
  const runtime = createContextRuntime();

  const gated = await maybeRefreshPreamble(
    deps({ isBrainAvailable: () => false }),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    new Map(),
    [],
  );
  expect(gated).toEqual({ refreshed: false, failed: false });

  const stale = await maybeRefreshPreamble(
    deps({ isCurrent: () => false }),
    runtime,
    SESSION,
    PROJECT,
    HOME,
    new Map(),
    [],
  );
  expect(stale).toEqual({ refreshed: false, failed: false });
});

test("a failed render toasts once and keeps serving the cached preamble", async () => {
  const { refreshPreambleContent } = await import("../src/refresh.ts");
  seedBrain();
  const runtime = createContextRuntime();
  const cache = new Map();
  const messages = [
    { role: "user", content: [{ type: "text", text: "lorem ipsum dolor sit amet ".repeat(2000) }] },
  ];
  const reported: string[] = [];
  const deps = {
    config: { enabled: true },
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportFailure: (sessionID: string) => {
      reported.push(sessionID);
    },
    failureNotices: new Set<string>(),
  };
  const invoke = () =>
    refreshPreambleContent(
      deps,
      runtime,
      SESSION,
      PROJECT,
      HOME,
      cache as never,
      messages,
      "cached",
    );

  expect(await invoke()).toBe("cached");

  // Break the render after the baseline: reading a directory as a file
  // throws instead of returning a diagnostic. The mtime bump forces the
  // fingerprint to move: without it the seed and the swap can share one
  // millisecond tick, the fingerprint compares equal, and the refresh
  // (correctly, by its own rules) stays quiet — no toast. Same hazard
  // class as rewriteCatalog above.
  fs.unlinkSync(`${PROJECT}/.vcc-brain/vcc-brain.md`);
  fs.mkdirSync(`${PROJECT}/.vcc-brain/vcc-brain.md`);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(`${PROJECT}/.vcc-brain/vcc-brain.md`, later, later);

  expect(await invoke()).toBe("cached");
  expect(await invoke()).toBe("cached");
  expect(reported).toEqual([SESSION]);
});

test("records the request size so step anchoring never double-counts", async () => {
  const { refreshPreambleContent } = await import("../src/refresh.ts");
  seedBrain();
  const runtime = createContextRuntime();
  const messages = [
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "user", content: [{ type: "text", text: "two" }] },
  ];

  await refreshPreambleContent(
    {
      config: { enabled: true },
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportFailure: () => {},
      failureNotices: new Set(),
    },
    runtime,
    SESSION,
    PROJECT,
    HOME,
    new Map(),
    messages,
    "cached",
  );

  // Without this write the step anchor covers zero messages and every
  // message gets counted twice, silently disabling the estimate floor.
  expect(sessionRuntime(runtime, SESSION).lastMessageCount).toBe(2);
});
