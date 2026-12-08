import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  countPiCompletedToolCalls,
  markPiRefreshPending,
  maybeRefreshPiPreambleAndRemind,
  type PiRefreshOptions,
} from "../src/refresh.ts";
import {
  createPiSessionRuntime,
  isPiBrainAvailable,
  setPiBrainAvailable,
  type PiSessionRuntime,
} from "../src/session-runtime.ts";

let home = "";
let project = "";
let sessionDir = "";
let runtime: PiSessionRuntime;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pi-refresh-home-"));
  project = await mkdtemp(join(tmpdir(), "pi-refresh-proj-"));
  sessionDir = await mkdtemp(join(tmpdir(), "pi-refresh-session-"));
  runtime = createPiSessionRuntime();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
  await rm(sessionDir, { recursive: true, force: true });
});

function toolCall(id: string, name = "read") {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: {} }],
  };
}

function toolResult(toolCallId: string, isError = false) {
  return {
    role: "toolResult",
    toolCallId,
    isError,
    content: [{ type: "text", text: "output" }],
  };
}

async function enableSettings(value: unknown) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(join(home, ".pi", "agent", "settings.json"), JSON.stringify(value));
}

function options(overrides: Partial<PiRefreshOptions> = {}): PiRefreshOptions {
  return {
    sessionID: "refresh-session",
    receiptRoot: join(sessionDir, "receipts"),
    projectDirectory: project,
    homeDirectory: home,
    messages: [],
    usageTokens: 50000,
    baseContent: "base preamble",
    maintenance: true,
    renderFresh: async () => ({ loaded: true, initialized: true, text: "fresh preamble" }),
    ...overrides,
  };
}

// Moves the preamble fingerprint by touching a fingerprinted Brain file.
async function moveBrain() {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(project, ".vcc-brain-shared"), { recursive: true });
  const file = join(project, ".vcc-brain-shared", "vcc-brain.md");
  await writeFile(file, `# brain ${Date.now()}\n`);
  const future = new Date(Date.now() + 60000);
  await utimes(file, future, future);
}

describe("countPiCompletedToolCalls", () => {
  test("pairs assistant calls with their results", () => {
    const messages = [toolCall("a"), toolCall("b"), toolResult("a"), toolResult("b")];
    expect(countPiCompletedToolCalls(messages)).toBe(2);
  });

  test("error results still count; unpaired calls do not", () => {
    const messages = [toolCall("a"), toolCall("orphan"), toolResult("a", true)];
    expect(countPiCompletedToolCalls(messages)).toBe(1);
  });

  test("the adapter's own vcc-brain tools are excluded", () => {
    const messages = [
      toolCall("a", "vcc-brain-recall"),
      toolResult("a"),
      toolCall("b", "read"),
      toolResult("b"),
    ];
    expect(countPiCompletedToolCalls(messages)).toBe(1);
  });

  test("a result belonging to an own-tool call never pairs a foreign call", () => {
    const messages = [toolCall("x", "vcc-brain-recall"), toolCall("x", "read"), toolResult("x")];
    expect(countPiCompletedToolCalls(messages)).toBe(0);
  });

  test("empty history counts zero", () => {
    expect(countPiCompletedToolCalls([])).toBe(0);
  });
});

describe("maybeRefreshPiPreambleAndRemind", () => {
  test("both disabled keeps the base content without rendering", async () => {
    const renderFresh = vi.fn(async () => ({ loaded: true, initialized: true, text: "fresh" }));
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ renderFresh }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
    expect(renderFresh).not.toHaveBeenCalled();
  });

  test("stays silent without an initialized Brain, even when enabled", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    const renderFresh = vi.fn(async () => ({ loaded: true, initialized: true, text: "fresh" }));
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ renderFresh }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
    expect(renderFresh).not.toHaveBeenCalled();
  });

  test("first evaluation seeds the baseline without refreshing", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    const renderFresh = vi.fn(async () => ({
      loaded: true,
      initialized: true,
      text: "fresh preamble",
    }));
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ renderFresh }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
    expect(renderFresh).not.toHaveBeenCalled();
  });

  test("a Brain move above the floor re-renders", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    await moveBrain();
    const result = await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    expect(result).toEqual({
      content: "fresh preamble",
      refreshed: true,
      cacheable: "fresh preamble",
    });
  });

  test("a Brain move below the floor stays cached", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    await moveBrain();
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ usageTokens: 100 }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
  });

  test("post-compaction bypasses the floor exactly once", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    await moveBrain();
    markPiRefreshPending(runtime, "refresh-session");
    const first = await maybeRefreshPiPreambleAndRemind(
      options({ usageTokens: 100 }),
      runtime,
      undefined,
    );
    expect(first).toEqual({
      content: "fresh preamble",
      refreshed: true,
      cacheable: "fresh preamble",
    });
    await moveBrain();
    const second = await maybeRefreshPiPreambleAndRemind(
      options({ usageTokens: 100 }),
      runtime,
      undefined,
    );
    expect(second).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
  });

  test("a stale pending flag never grants a later opt-in a bypass", async () => {
    await enableSettings({ "vcc-brain": {} });
    setPiBrainAvailable(runtime, "refresh-session", true);
    markPiRefreshPending(runtime, "refresh-session");
    await maybeRefreshPiPreambleAndRemind(options({ usageTokens: 100 }), runtime, undefined);
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    // Baseline seeds on this first enabled evaluation.
    await maybeRefreshPiPreambleAndRemind(options({ usageTokens: 100 }), runtime, undefined);
    await moveBrain();
    // The long-ago compaction must not bypass the floor now.
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ usageTokens: 100 }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
  });

  test("crossing the tool-call threshold appends the reminder once per era", async () => {
    await enableSettings({
      "vcc-brain": { brainUpdates: { enabled: true, toolCallThreshold: 2 } },
    });
    setPiBrainAvailable(runtime, "refresh-session", true);
    const pair = (id: string) => [toolCall(id), toolResult(id)];
    const two = [...pair("a"), ...pair("b")];
    // First observation seeds the baseline; nothing new yet.
    const seeded = await maybeRefreshPiPreambleAndRemind(
      options({ messages: two }),
      runtime,
      undefined,
    );
    expect(seeded).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
    const four = [...two, ...pair("c"), ...pair("d")];
    const reminded = await maybeRefreshPiPreambleAndRemind(
      options({ messages: four }),
      runtime,
      undefined,
    );
    expect(reminded.content).toContain("<vcc-brain-brain-update-reminder>");
    // Reminder-only appends never claim a fresh render.
    expect(reminded.refreshed).toBe(false);
    // Same era stays quiet after reminding once.
    const again = await maybeRefreshPiPreambleAndRemind(
      options({ messages: four }),
      runtime,
      undefined,
    );
    expect(again.content).not.toContain("<vcc-brain-brain-update-reminder>");
  });

  test("maintenance false suppresses the reminder for the agent", async () => {
    await enableSettings({
      "vcc-brain": { brainUpdates: { enabled: true, toolCallThreshold: 1 } },
    });
    setPiBrainAvailable(runtime, "refresh-session", true);
    const pair = (id: string) => [toolCall(id), toolResult(id)];
    const two = [...pair("a"), ...pair("b")];
    await maybeRefreshPiPreambleAndRemind(options({ messages: two }), runtime, undefined);
    const reminded = await maybeRefreshPiPreambleAndRemind(
      options({ messages: [...two, ...pair("c")], maintenance: false }),
      runtime,
      undefined,
    );
    expect(reminded.content).not.toContain("<vcc-brain-brain-update-reminder>");
  });

  test("a sub-floor Brain change does not reset the reminder baseline", async () => {
    await enableSettings({
      "vcc-brain": { brainUpdates: { enabled: true, toolCallThreshold: 1 } },
    });
    setPiBrainAvailable(runtime, "refresh-session", true);
    const pair = (id: string) => [toolCall(id), toolResult(id)];
    // First observation seeds the baseline with one completed call.
    const one = [...pair("a")];
    const seeded = await maybeRefreshPiPreambleAndRemind(
      options({ messages: one }),
      runtime,
      undefined,
    );
    expect(seeded.content).not.toContain("<vcc-brain-brain-update-reminder>");
    // The Brain moves, but context stays below the refresh floor: the
    // refresh defers, and the reminder must keep accumulating against the
    // previous era instead of re-baselining on every sub-floor event.
    await moveBrain();
    const two = [...one, ...pair("b")];
    const reminded = await maybeRefreshPiPreambleAndRemind(
      options({ messages: two, usageTokens: 100 }),
      runtime,
      undefined,
    );
    expect(reminded.content).toContain("<vcc-brain-brain-update-reminder>");
    expect(reminded.refreshed).toBe(false);
  });

  test("a failed fresh render keeps the base content", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    await moveBrain();
    const result = await maybeRefreshPiPreambleAndRemind(
      options({ renderFresh: async () => ({ loaded: false, initialized: false, text: "" }) }),
      runtime,
      undefined,
    );
    expect(result).toEqual({
      content: "base preamble",
      refreshed: false,
      cacheable: "base preamble",
    });
  });

  test("a failed fresh render clears Brain availability", async () => {
    await enableSettings({ "vcc-brain": { preambleRefresh: { enabled: true } } });
    setPiBrainAvailable(runtime, "refresh-session", true);
    await maybeRefreshPiPreambleAndRemind(options(), runtime, undefined);
    await moveBrain();
    await maybeRefreshPiPreambleAndRemind(
      options({ renderFresh: async () => ({ loaded: false, initialized: false, text: "" }) }),
      runtime,
      undefined,
    );
    // The render attempt just proved the Brain unreadable: enforcement
    // fails closed from here even though the cached preamble claims otherwise.
    expect(isPiBrainAvailable(runtime, "refresh-session")).toBe(false);
  });
});

test("the cacheable base never carries the reminder, even across a refresh (H7)", async () => {
  await enableSettings({
    "vcc-brain": {
      preambleRefresh: { enabled: true },
      brainUpdates: { enabled: true, toolCallThreshold: 1 },
    },
  });
  setPiBrainAvailable(runtime, "refresh-session", true);
  const pair = (id: string) => [toolCall(id), toolResult(id)];
  // Seed the baseline, then cross the threshold: the reminder fires on the
  // request only, and the cacheable base stays clean.
  await maybeRefreshPiPreambleAndRemind(options({ messages: [] }), runtime, undefined);
  const reminded = await maybeRefreshPiPreambleAndRemind(
    options({ messages: pair("a") }),
    runtime,
    undefined,
  );
  expect(reminded.refreshed).toBe(false);
  expect(reminded.content).toContain("<vcc-brain-brain-update-reminder>");
  expect(reminded.cacheable).toBe("base preamble");
  // The Brain moves and refresh fires: the new era re-baselines the
  // reminder, and the cacheable base is exactly the fresh render.
  await moveBrain();
  const result = await maybeRefreshPiPreambleAndRemind(
    options({ messages: [...pair("a"), ...pair("b")], usageTokens: 50000 }),
    runtime,
    undefined,
  );
  expect(result.refreshed).toBe(true);
  expect(result.cacheable).toBe("fresh preamble");
  expect(result.cacheable).not.toContain("<vcc-brain-brain-update-reminder>");
});
