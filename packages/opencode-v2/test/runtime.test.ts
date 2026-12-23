import { appendReceipt, readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import {
  createContextRuntime,
  ensureSessionHydrated,
  MAX_WINDOW_LOOKUP_ATTEMPTS,
  reportReceiptFailureOnce,
  resolveWindowTokens,
  sessionRuntime,
  sharedContextRuntime,
} from "../src/runtime.ts";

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

const STATE = "/state";
const SESSION = "ses_test";

beforeEach(() => {
  vol.reset();
});

test("seeds trigger state from trim and compact receipts, skipping manual", async () => {
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "trim",
    trigger: "hard-cap",
    at: "2026-10-04T12:00:00Z",
    tokens: 260000,
    removed: 8000,
    omissions: 1,
  });
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "compact",
    trigger: "task-complete",
    at: "2026-10-04T12:30:00Z",
    summarized: 100000,
    engine: "vcc",
    summaryTokens: 20000,
  });
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "compact",
    trigger: "manual",
    at: "2026-10-04T12:31:00Z",
    summarized: 90000,
    engine: "shaped",
    summaryTokens: null,
  });

  const runtime = createContextRuntime();
  await ensureSessionHydrated(STATE, runtime, SESSION);

  expect(sessionRuntime(runtime, SESSION).triggerState).toEqual({
    fired: { "hard-cap": 260000, "task-complete": 100000 },
  });
});

test("ignores cache-step receipts during hydration while reading them from disk", async () => {
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "cache-step",
    harness: "opencode",
    source: "live",
    sessionId: SESSION,
    seq: null,
    at: "2026-12-23T15:00:00.000Z",
    endedAtMs: 1_796_000_000_000,
    modelKey: "p/m",
    input: 100,
    cacheRead: 500,
    cacheWrite: 0,
    costUsd: 0,
    sameModel: true,
    systemChanged: false,
    toolsChanged: false,
    prefixCommonTokensEst: 500,
    prefixTotalTokensEst: 600,
    msSincePrevStep: 2000,
    cacheTtlMs: 300_000,
  });
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "trim",
    trigger: "ratio",
    at: "2026-12-23T15:01:00.000Z",
    tokens: 120_000,
    removed: 40_000,
    omissions: 3,
  });

  const read = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(read.ok && read.value.filter(receipt => receipt.kind === "cache-step")).toHaveLength(1);

  const runtime = createContextRuntime();
  await ensureSessionHydrated(STATE, runtime, SESSION);
  expect(sessionRuntime(runtime, SESSION).triggerState).toEqual({ fired: { ratio: 120_000 } });
  expect(sessionRuntime(runtime, SESSION).lastCompactionFailure).toBeNull();
  expect(runtime.refusals.has(SESSION)).toBe(false);
});

test("records prior refusals so they are not logged twice", async () => {
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "refusal",
    at: "2026-10-04T13:00:00Z",
    reason: "brain-unavailable",
  });

  const runtime = createContextRuntime();
  await ensureSessionHydrated(STATE, runtime, SESSION);

  expect(runtime.refusals.has(SESSION)).toBe(true);
});

test("second hydration does not overwrite live state", async () => {
  const runtime = createContextRuntime();
  await ensureSessionHydrated(STATE, runtime, SESSION);

  const session = sessionRuntime(runtime, SESSION);
  session.triggerState = { fired: { ratio: 50000 } };
  await ensureSessionHydrated(STATE, runtime, SESSION);

  expect(session.triggerState).toEqual({ fired: { ratio: 50000 } });
});

test("missing log seeds nothing and never throws", async () => {
  const runtime = createContextRuntime();
  await ensureSessionHydrated(STATE, runtime, SESSION);

  expect(sessionRuntime(runtime, SESSION).triggerState).toEqual({ fired: {} });
  expect(runtime.refusals.has(SESSION)).toBe(false);
});

test("merges seeded state under live state, live winning ties", async () => {
  await appendReceipt(`${STATE}/context-log`, SESSION, {
    kind: "trim",
    trigger: "hard-cap",
    at: "2026-10-04T12:00:00Z",
    tokens: 260000,
    removed: 8000,
    omissions: 1,
  });

  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, SESSION);
  session.triggerState = { fired: { ratio: 50000 } };
  await ensureSessionHydrated(STATE, runtime, SESSION);

  expect(session.triggerState).toEqual({ fired: { "hard-cap": 260000, ratio: 50000 } });
  expect(runtime.hydrated.has(SESSION)).toBe(true);
});

const MODEL_A = { id: "anthropic/claude-sonnet-4", providerID: "anthropic" };
const MODEL_B = { id: "openai/gpt-5", providerID: "openai" };

function listContext(entries: { id: string; limit: { context: number } }[]) {
  return { model: { list: vi.fn(async () => ({ data: entries })) } } as never;
}

test("resolves the window once and caches it per model", async () => {
  const context = listContext([{ id: MODEL_A.id, limit: { context: 200000 } }]);
  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, "ses_a");

  expect(await resolveWindowTokens(context, session, MODEL_A)).toBe(200000);
  expect(await resolveWindowTokens(context, session, MODEL_A)).toBe(200000);
  expect(context.model.list).toHaveBeenCalledTimes(1);
});

test("re-resolves when the model changes mid-session", async () => {
  const context = listContext([
    { id: MODEL_A.id, limit: { context: 200000 } },
    { id: MODEL_B.id, limit: { context: 400000 } },
  ]);
  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, "ses_a");

  expect(await resolveWindowTokens(context, session, MODEL_A)).toBe(200000);
  expect(await resolveWindowTokens(context, session, MODEL_B)).toBe(400000);
  expect(context.model.list).toHaveBeenCalledTimes(2);
});

test("stops retrying an unlisted model after a bounded number of attempts", async () => {
  const context = listContext([]);
  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, "ses_a");

  for (let attempt = 0; attempt < MAX_WINDOW_LOOKUP_ATTEMPTS + 2; attempt++) {
    expect(await resolveWindowTokens(context, session, MODEL_A)).toBeNull();
  }
  expect(context.model.list).toHaveBeenCalledTimes(MAX_WINDOW_LOOKUP_ATTEMPTS);
});

test("a later success resets the failure count", async () => {
  const list = vi.fn(async () => ({ data: [] as { id: string; limit: { context: number } }[] }));
  const context = { model: { list } } as never;
  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, "ses_a");

  await resolveWindowTokens(context, session, MODEL_A);
  expect(session.windowFailures).toBe(1);

  list.mockResolvedValueOnce({ data: [{ id: MODEL_A.id, limit: { context: 200000 } }] });
  expect(await resolveWindowTokens(context, session, MODEL_A)).toBe(200000);
  expect(session.windowFailures).toBe(0);
});

test("shared runtime preserves fired state across reloads", async () => {
  const first = sharedContextRuntime();
  const second = sharedContextRuntime();
  expect(second).toBe(first);

  const session = sessionRuntime(first, "ses_reload_probe");
  session.triggerState = { fired: { "task-complete": 100000 } };
  // A reloaded setup gets the same instance: the next terminal signal with
  // the same estimate dedups instead of firing a second compaction.
  expect(sessionRuntime(second, "ses_reload_probe").triggerState).toEqual({
    fired: { "task-complete": 100000 },
  });
  // Clean up so later tests in this worker see a fresh probe entry.
  session.triggerState = { fired: {} };
});

test("surfaces a receipt failure once per session", () => {
  const runtime = createContextRuntime();
  const reportReceiptFailure = vi.fn();
  const deps = { reportReceiptFailure };

  reportReceiptFailureOnce(runtime, deps, "ses_test", "trim");
  reportReceiptFailureOnce(runtime, deps, "ses_test", "compact");
  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(reportReceiptFailure).toHaveBeenCalledWith("ses_test", "trim");

  reportReceiptFailureOnce(runtime, deps, "ses_other", "trim");
  expect(reportReceiptFailure).toHaveBeenCalledTimes(2);
});

test("surfaces a sessionless failure once per process", () => {
  const runtime = createContextRuntime();
  const reportReceiptFailure = vi.fn();
  const deps = { reportReceiptFailure };

  reportReceiptFailureOnce(runtime, deps, null, "event-stream");
  reportReceiptFailureOnce(runtime, deps, null, "event-stream");
  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(reportReceiptFailure).toHaveBeenCalledWith(null, "event-stream");
});

test("a stale generation never consumes the reporting budget", () => {
  const runtime = createContextRuntime();
  const reportReceiptFailure = vi.fn();

  reportReceiptFailureOnce(
    runtime,
    { reportReceiptFailure, isCurrent: () => false },
    "ses_test",
    "trim",
  );
  expect(reportReceiptFailure).not.toHaveBeenCalled();

  // The budget is intact: the live generation's later failure still reports.
  reportReceiptFailureOnce(runtime, { reportReceiptFailure }, "ses_test", "trim");
  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
});

test("shared runtime is pinned to globalThis so a module reload keeps it", () => {
  const runtime = sharedContextRuntime();

  expect(
    (globalThis as unknown as { __vccBrainContextRuntime: unknown }).__vccBrainContextRuntime,
  ).toBe(runtime);
});

test("sessionRuntime initializes and backfills retention and outbound fields", () => {
  const runtime = createContextRuntime();
  const session = sessionRuntime(runtime, "ses_sweep");
  expect(session.lastOmissionFullSweepAt).toBeNull();
  expect(session.lastOutboundLocalTokens).toBeNull();

  (session as { lastOmissionFullSweepAt?: number | null }).lastOmissionFullSweepAt = undefined;
  (session as { lastOutboundLocalTokens?: number | null }).lastOutboundLocalTokens = undefined;
  expect(sessionRuntime(runtime, "ses_sweep").lastOmissionFullSweepAt).toBeNull();
  expect(sessionRuntime(runtime, "ses_sweep").lastOutboundLocalTokens).toBeNull();

  expect(runtime.lastGlobalOmissionSweepAt).toBeNull();
});

test("sharedContextRuntime backfills lastGlobalOmissionSweepAt on a pinned legacy runtime", () => {
  const key = "__vccBrainContextRuntime";
  const shared = globalThis as Record<string, unknown>;
  const hadOwn = Object.hasOwn(shared, key);
  const previous = shared[key];
  try {
    shared[key] = {
      sessions: new Map(),
      refusals: new Set(),
      reportedReceiptFailures: new Set(),
      hydrated: new Set(),
      pendingCauses: new Map(),
      pendingAnchors: new Map(),
    };
    const runtime = sharedContextRuntime();
    expect(runtime.lastGlobalOmissionSweepAt).toBeNull();
  } finally {
    if (hadOwn) {
      shared[key] = previous;
    } else {
      delete shared[key];
    }
  }
});
