import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import type { ContextManagementConfig } from "../src/context-config.ts";
import {
  dispatchEvent,
  registerCompletionTrigger,
  requestSessionCompaction,
} from "../src/events.ts";
import { createContextRuntime, sessionRuntime } from "../src/runtime.ts";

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

const STEP_TOKENS = {
  input: 1200,
  output: 340,
  reasoning: 0,
  cache: { read: 5600, write: 7800 },
};

function succeededEvent(sessionID: string) {
  return { type: "session.execution.succeeded", data: { sessionID } };
}

function stepEvent(sessionID: string) {
  return { type: "session.step.ended", data: { sessionID, tokens: STEP_TOKENS } };
}

function observe(runtime: ReturnType<typeof createContextRuntime>, estimate: number) {
  const session = sessionRuntime(runtime, SESSION);
  session.lastEstimate = estimate;
  session.windowTokens = 100000;
}

beforeEach(() => {
  vol.reset();
});

test("requests compaction once when a run succeeds above the floor", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).toHaveBeenCalledWith(SESSION, "task-complete");
  // The record is written by the compaction hook at execution, not here: a
  // requested but never-executed compaction leaves no record.
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toEqual([]);
});

test("stays silent below the floor", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 31999);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).not.toHaveBeenCalled();
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toEqual([]);
});

test("stays silent with no observed request", async () => {
  const runtime = createContextRuntime();
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).not.toHaveBeenCalled();
});

test("dedups a second success without growth", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);
  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("ignores sibling and unknown events", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(
    { type: "session.execution.failed", data: { sessionID: SESSION } },
    deps,
    runtime,
  );
  await dispatchEvent(
    { type: "session.execution.interrupted", data: { sessionID: SESSION } },
    deps,
    runtime,
  );
  await dispatchEvent({ type: "session.created", data: { sessionID: SESSION } }, deps, runtime);
  await dispatchEvent(null, deps, runtime);
  await dispatchEvent({ type: 42 }, deps, runtime);

  expect(requestCompaction).not.toHaveBeenCalled();
});

test("anchors the estimator on step tokens", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction: () => true,
  };

  await dispatchEvent(stepEvent(SESSION), deps, runtime);

  const session = sessionRuntime(runtime, SESSION);
  // Provider total (input + cache read + cache write) calibrates against the
  // outbound local size recorded by the context hook, not message count.
  expect(session.estimator).toEqual({ providerTotalTokens: null, outboundLocalTokens: null });

  session.lastOutboundLocalTokens = 10_000;
  await dispatchEvent(stepEvent(SESSION), deps, runtime);
  expect(session.estimator).toEqual({
    providerTotalTokens: 1200 + 5600 + 7800,
    outboundLocalTokens: 10_000,
  });
});

test("ignores steps with malformed tokens", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction: () => true,
  };

  await dispatchEvent(
    { type: "session.step.ended", data: { sessionID: SESSION, tokens: { input: "lots" } } },
    deps,
    runtime,
  );

  expect(sessionRuntime(runtime, SESSION).estimator).toEqual({
    providerTotalTokens: null,
    outboundLocalTokens: null,
  });
});

test("subscription consumes the stream without blocking setup", async () => {
  async function* stream() {
    yield succeededEvent(SESSION);
  }
  const subscribe = vi.fn(() => stream());
  const context = { event: { subscribe } } as never;
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);

  registerCompletionTrigger(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    runtime,
  );
  expect(subscribe).toHaveBeenCalled();

  await vi.waitFor(() => expect(requestCompaction).toHaveBeenCalledWith(SESSION, "task-complete"));
});

test("requests compaction through the current session client", () => {
  const compact = vi.fn(async (_input: unknown) => ({}));
  const context = { session: { compact } } as never;
  const runtime = createContextRuntime();

  expect(requestSessionCompaction(context, runtime, SESSION, "task-complete")).toBe(true);

  expect(compact).toHaveBeenCalledWith({ sessionID: SESSION });
  expect(runtime.pendingCauses.get(SESSION)).toMatchObject({ cause: "task-complete" });
});

test("records no cause on hosts without session.compact", () => {
  const context = { session: {} } as never;
  const runtime = createContextRuntime();

  expect(requestSessionCompaction(context, runtime, SESSION, "ratio")).toBe(false);
  expect(runtime.pendingCauses.has(SESSION)).toBe(false);
});

test("drops the cause when the host rejects the request", async () => {
  const compact = vi.fn(async (_input: unknown) => {
    throw new Error("denied");
  });
  const context = { session: { compact } } as never;
  const runtime = createContextRuntime();

  requestSessionCompaction(context, runtime, SESSION, "hard-cap");
  await vi.waitFor(() => expect(runtime.pendingCauses.has(SESSION)).toBe(false));
});

test("refuses the completion trigger when the Brain is unavailable", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => false,
    reportReceiptFailure: () => undefined,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).not.toHaveBeenCalled();
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "refusal",
    reason: "brain-unavailable",
  });
});

test("ignores events once the setup is stale (reload without disposal)", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
    isCurrent: () => false,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);
  await dispatchEvent(stepEvent(SESSION), deps, runtime);

  // Regression: a superseded setup's loop must no-op instead of firing with
  // empty dedup state — this was the task-complete double-compact loop.
  expect(requestCompaction).not.toHaveBeenCalled();
  expect(sessionRuntime(runtime, SESSION).triggerState).toEqual({ fired: {} });
});

test("drops the trigger when a reload lands mid-hydration", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  let live = true;
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    requestCompaction,
    isCurrent: () => live,
  };

  const dispatch = dispatchEvent(succeededEvent(SESSION), deps, runtime);
  live = false; // teardown/reload lands inside the hydration await
  await dispatch;

  // Regression: the entry check alone is not enough — recording the fired
  // trigger without dispatching the compaction would leave a phantom dedup
  // entry (with no receipt anywhere) that silently drops the next reload's
  // legitimate compaction.
  expect(requestCompaction).not.toHaveBeenCalled();
  expect(sessionRuntime(runtime, SESSION).triggerState).toEqual({ fired: {} });
});

test("stops consuming once the teardown signal aborts", async () => {
  async function* stream() {
    yield succeededEvent(SESSION);
    yield succeededEvent(SESSION);
  }
  const subscribe = vi.fn(() => stream());
  const context = { event: { subscribe } } as never;
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const controller = new AbortController();
  controller.abort();

  registerCompletionTrigger(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    runtime,
    { signal: controller.signal },
  );

  expect(subscribe).toHaveBeenCalledWith({ signal: controller.signal });
  // The aborted stream ends without dispatching: poll for the quiet state
  // with the file's vi.waitFor idiom instead of a wall-clock sleep.
  await vi.waitFor(() => expect(requestCompaction).not.toHaveBeenCalled());
});

test("resubscribes once when the stream throws, then dispatches on the new stream", async () => {
  async function* dying() {
    yield succeededEvent(SESSION);
    throw new Error("boom");
  }
  async function* healthy() {
    yield succeededEvent(SESSION);
  }
  const streams = [dying(), healthy()];
  const subscribe = vi.fn(() => streams.shift() ?? healthy());
  const context = { event: { subscribe } } as never;
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);

  registerCompletionTrigger(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    runtime,
  );

  // First success dispatches, the throw resubscribes, the second success
  // dispatches from the new stream — then dedup quiets the follow-up.
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(requestCompaction).toHaveBeenCalledTimes(1));
});

test("stops after the second stream failure without further subscribes", async () => {
  async function* dying(): AsyncGenerator<unknown> {
    yield await Promise.reject(new Error("boom"));
  }
  const subscribe = vi.fn(() => dying());
  const context = { event: { subscribe } } as never;
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const reportReceiptFailure = vi.fn();

  registerCompletionTrigger(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure,
      requestCompaction,
    },
    runtime,
  );

  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
  // The remaining work after the second failure is pure microtasks (throw
  // handling, error-channel notice, return); flush instead of sleeping.
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
  }
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(requestCompaction).not.toHaveBeenCalled();
  // Exhaustion surfaces once through the error channel, not stderr.
  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(reportReceiptFailure).toHaveBeenCalledWith(null, "event-stream");
});

test("surfaces a failed refusal receipt instead of failing silently", async () => {
  // Block the receipt path: the log file position holds a directory, so the
  // append fails while the run itself succeeds.
  fs.mkdirSync(`${STATE}/context-log`, { recursive: true });
  fs.mkdirSync(`${STATE}/context-log/${SESSION}.log`);
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const reportReceiptFailure = vi.fn();

  await dispatchEvent(
    succeededEvent(SESSION),
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => false,
      reportReceiptFailure,
      requestCompaction: vi.fn(() => true),
    },
    runtime,
  );

  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(reportReceiptFailure).toHaveBeenCalledWith(SESSION, "refusal");
});

function failedCompactionEvent(sessionID: string) {
  return { type: "session.compaction.failed", data: { sessionID } };
}

function endedCompactionEvent(sessionID: string) {
  return { type: "session.compaction.ended", data: { sessionID } };
}

test("ignores a failed compaction when no request was observed", async () => {
  const runtime = createContextRuntime();
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };

  // A host-initiated failure on a fresh session stamps nothing: there is no
  // estimate we would re-request on, so the first legitimate request must
  // not burn the cooldown window.
  await dispatchEvent(failedCompactionEvent(SESSION), deps, runtime);
  expect(sessionRuntime(runtime, SESSION).lastCompactionFailure).toBeNull();

  observe(runtime, 100000);
  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("suppresses a repeat request after the host reports a failed compaction", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);
  expect(requestCompaction).toHaveBeenCalledTimes(1);

  // The host attempted our compaction and failed before the compaction hook
  // ran (nothing to compact): re-requesting on the same estimate would add a
  // second driver to the host's own retry loop.
  await dispatchEvent(failedCompactionEvent(SESSION), deps, runtime);
  observe(runtime, 200000);
  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("requests again after a successful compaction clears the failure", async () => {
  const runtime = createContextRuntime();
  observe(runtime, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, runtime);
  await dispatchEvent(failedCompactionEvent(SESSION), deps, runtime);
  await dispatchEvent(endedCompactionEvent(SESSION), deps, runtime);
  observe(runtime, 200000);
  await dispatchEvent(succeededEvent(SESSION), deps, runtime);

  expect(requestCompaction).toHaveBeenCalledTimes(2);
});

test("failure backoff survives a fresh process mid-cooldown", async () => {
  const before = createContextRuntime();
  observe(before, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, before);
  expect(requestCompaction).toHaveBeenCalledTimes(1);
  await dispatchEvent(failedCompactionEvent(SESSION), deps, before);

  // A restart wipes memory but not the disk record: the fresh process
  // hydrates the backoff on first touch and stays suppressed instead of
  // rejoining the host's retry loop.
  const after = createContextRuntime();
  observe(after, 100000);
  await dispatchEvent(succeededEvent(SESSION), deps, after);

  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("ended event clears the persisted backoff across a restart", async () => {
  const before = createContextRuntime();
  observe(before, 100000);
  const requestCompaction = vi.fn(() => true);
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };

  await dispatchEvent(succeededEvent(SESSION), deps, before);
  await dispatchEvent(failedCompactionEvent(SESSION), deps, before);
  await dispatchEvent(endedCompactionEvent(SESSION), deps, before);

  const after = createContextRuntime();
  observe(after, 100000);
  await dispatchEvent(succeededEvent(SESSION), deps, after);

  expect(requestCompaction).toHaveBeenCalledTimes(2);
});

test("skips a second request while one is already outstanding", () => {
  const compact = vi.fn(async (_input: unknown) => ({}));
  const context = { session: { compact } } as never;
  const runtime = createContextRuntime();
  runtime.pendingCauses.set(SESSION, { cause: "task-complete", at: Date.now() });

  expect(requestSessionCompaction(context, runtime, SESSION, "task-complete")).toBe(false);

  expect(compact).not.toHaveBeenCalled();
});

test("requests again after the outstanding entry expires", () => {
  const compact = vi.fn(async (_input: unknown) => ({}));
  const context = { session: { compact } } as never;
  const runtime = createContextRuntime();
  runtime.pendingCauses.set(SESSION, { cause: "task-complete", at: 0 });

  expect(requestSessionCompaction(context, runtime, SESSION, "task-complete")).toBe(true);

  expect(compact).toHaveBeenCalledWith({ sessionID: SESSION });
});
