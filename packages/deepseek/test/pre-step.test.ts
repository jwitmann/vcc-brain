import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

const coreMocks = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: coreMocks.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: coreMocks.renderPreamble,
}));

import type { Context } from "@deepseek-ai/cordis";
import {
  FAILURE_BACKOFF_VERSION,
  failureBackoffGet,
} from "@jwitmann/vcc-brain-core/context/failure-backoff";

import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { dispatchSessionEvent, registerSessionObservers } from "../src/events.ts";
import { apply } from "../src/index.ts";
import {
  maybeEnforceCompaction,
  type CompactionService,
  isDshVccCompactionService,
  type PreStepDeps,
  registerLoopEnforcement,
} from "../src/pre-step.ts";
import {
  createDshRuntime,
  type DshRuntime,
  ensureSessionHydrated,
  PENDING_CAUSE_TTL_MS,
  sessionRuntime,
} from "../src/runtime.ts";

function deps(overrides: Partial<PreStepDeps> = {}): PreStepDeps {
  return {
    config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
    stateDirectory: "/tmp/vcc-brain-dsh-test-state",
    compaction: {
      compactIfNeeded: () => {
        throw new Error("no compaction service in this test");
      },
    },
    isBrainAvailable: () => true,
    reportReceiptFailure: () => undefined,
    ...overrides,
  };
}

function payload(sessionId = "session-test", signal = new AbortController().signal): unknown {
  return { agent: { session: { id: sessionId } }, signal };
}

describe("pre-step enforcement", () => {
  test("enforces stashed pressure intent once via host policy", async () => {
    const runtime = createDshRuntime();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "ratio", estimate: 100000, at: Date.now() };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({ compaction: { compactIfNeeded } }),
      runtime,
      Date.now(),
      { isIdleCaller: false },
    );
    expect(fired).toBe(true);
    expect(compactIfNeeded).toHaveBeenCalledOnce();
    expect(session.pendingCompaction).toBe(null);
  });

  test("stale intent expires without compacting", async () => {
    const runtime = createDshRuntime();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = {
      cause: "task-complete",
      estimate: 100000,
      at: Date.now() - PENDING_CAUSE_TTL_MS - 1000,
    };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({ compaction: { compactIfNeeded } }),
      runtime,
      Date.now(),
      { isIdleCaller: false },
    );
    expect(fired).toBe(false);
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  test("no intent or disabled config never fires", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    expect(
      await maybeEnforceCompaction(
        payload(),
        deps({ compaction: { compactIfNeeded } }),
        runtime,
        now,
        { isIdleCaller: false },
      ),
    ).toBe(false);
    expect(
      await maybeEnforceCompaction(
        payload(),
        deps({
          config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: false },
          compaction: { compactIfNeeded },
        }),
        runtime,
        now,
        { isIdleCaller: false },
      ),
    ).toBe(false);
    expect(compactIfNeeded).not.toHaveBeenCalled();
  });

  test("a host-reported failure suppresses dispatch under the cooldown", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "task-complete", estimate: 100000, at: now };
    session.lastCompactionFailure = { at: now, estimate: 100000 };
    session.lastEstimate = 100000;
    session.contextWindow = 1000000;

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({ compaction: { compactIfNeeded } }),
      runtime,
      now,
      { isIdleCaller: false },
    );
    expect(fired).toBe(false);
    expect(compactIfNeeded).not.toHaveBeenCalled();
    // Intent survives suppression: real growth past the failure re-arms.
    expect(session.pendingCompaction).not.toBe(null);
  });

  test("a dispatch throw arms the backoff instead of hot-looping", async () => {
    // Isolated state dir: arming now persists a disk record, which must
    // not leak into tests hydrating the shared dir.
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-pre-step-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const compactIfNeeded = vi.fn(async () => {
        throw new Error("transient host error");
      });
      const session = sessionRuntime(runtime, "session-test");
      session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };
      session.lastEstimate = 100000;
      session.contextWindow = 1000000;

      const fired = await maybeEnforceCompaction(
        payload(),
        deps({ compaction: { compactIfNeeded }, stateDirectory }),
        runtime,
        now,
        { isIdleCaller: false },
      );
      expect(fired).toBe(false);
      expect(session.lastCompactionFailure).toEqual({ at: now, estimate: 100000 });
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("a missing service skips enforcement and leaves the stash intact", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({ compaction: undefined, compactionForAgent: () => null }),
      runtime,
      now,
      { isIdleCaller: false },
    );
    expect(fired).toBe(false);
    expect(session.pendingCompaction).not.toBe(null);
  });

  test("a per-agent service covers a missing profile service", async () => {
    const runtime = createDshRuntime();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "ratio", estimate: 100000, at: Date.now() };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({
        compaction: undefined,
        compactionForAgent: () => ({ compactIfNeeded }),
      }),
      runtime,
      Date.now(),
      { isIdleCaller: false },
    );
    expect(fired).toBe(true);
    expect(compactIfNeeded).toHaveBeenCalledOnce();
    expect(session.pendingCompaction).toBe(null);
  });

  test("falls back to the /compact command when no compaction service resolves", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const agent = { session: { id: "session-test" } };
    const signal = new AbortController().signal;
    const execute = vi.fn(async () => ({
      result: {
        kind: "success",
        text: "Compacted 5 history items (~500 tokens).",
        sourceEventSeq: 12,
      },
    }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "task-complete", estimate: 100000, at: now };

    const fired = await maybeEnforceCompaction(
      { agent, signal },
      deps({
        compaction: undefined,
        compactionForAgent: () => null,
        commands: { execute },
      }),
      runtime,
      now,
      { isIdleCaller: true },
    );
    expect(fired).toBe(true);
    expect(execute).toHaveBeenCalledWith(agent, "/compact", [], signal);
    expect(session.pendingCompaction).toBe(null);
    expect(runtime.pendingCauses.has("session-test")).toBe(false);
  });

  test("a command-reported failure arms the backoff and drops the intent", async () => {
    // Isolated state dir: arming now persists a disk record, which must
    // not leak into tests hydrating the shared dir.
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-pre-step-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const execute = vi.fn(async () => ({ result: { kind: "error" } }));
      const session = sessionRuntime(runtime, "session-test");
      session.pendingCompaction = { cause: "task-complete", estimate: 100000, at: now };
      session.lastEstimate = 100000;
      session.contextWindow = 1000000;

      const fired = await maybeEnforceCompaction(
        payload(),
        deps({
          compaction: undefined,
          compactionForAgent: () => null,
          commands: { execute },
          stateDirectory,
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(fired).toBe(false);
      expect(session.pendingCompaction).toBe(null);
      expect(session.lastCompactionFailure).toEqual({ at: now, estimate: 100000 });
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("an unknown /compact command leaves the stash for a later composition", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const execute = vi.fn(async () => undefined);
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "task-complete", estimate: 100000, at: now };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({
        compaction: undefined,
        compactionForAgent: () => null,
        commands: { execute },
      }),
      runtime,
      now,
      { isIdleCaller: true },
    );
    expect(fired).toBe(false);
    expect(session.pendingCompaction).not.toBe(null);
  });

  test("a pre-step caller never drives the command fallback", async () => {
    // The backend refuses mid-loop agents, so only the idle listener allows
    // the `/compact` dispatch. A pre-step attempt leaves the stash for it.
    const runtime = createDshRuntime();
    const now = Date.now();
    const execute = vi.fn(async () => ({ result: { kind: "success" } }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({
        compaction: undefined,
        compactionForAgent: () => null,
        commands: { execute },
      }),
      runtime,
      now,
      { isIdleCaller: false },
    );
    expect(fired).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(session.pendingCompaction).not.toBe(null);
  });

  test("records the cause before invoking so the end-event receipt finds it", async () => {
    // The receipt is written when compaction/end lands, which can precede
    // the attempt's own resolution — the entry must already exist at
    // invoke time, not only after success resolves.
    const runtime = createDshRuntime();
    const now = Date.now();
    let observedAtInvoke: unknown = "unset";
    const execute = vi.fn(async () => {
      observedAtInvoke = runtime.pendingCauses.get("session-test");
      return {
        result: {
          kind: "success",
          text: "Compacted 5 history items (~500 tokens).",
          sourceEventSeq: 12,
        },
      };
    });
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({
        compaction: undefined,
        compactionForAgent: () => null,
        commands: { execute },
      }),
      runtime,
      now,
      { isIdleCaller: true },
    );
    expect(fired).toBe(true);
    expect(observedAtInvoke).toEqual({ cause: "ratio", estimate: 100000, at: now });
    expect(runtime.pendingCauses.has("session-test")).toBe(false);
  });

  test("a failed command attempt drops the cause entry it recorded", async () => {
    // Isolated state dir: arming now persists a disk record, which must
    // not leak into tests hydrating the shared dir.
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-pre-step-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const execute = vi.fn(async () => ({ result: { kind: "error" } }));
      const session = sessionRuntime(runtime, "session-test");
      session.pendingCompaction = { cause: "task-complete", estimate: 100000, at: now };
      session.lastEstimate = 100000;
      session.contextWindow = 1000000;

      const fired = await maybeEnforceCompaction(
        payload(),
        deps({
          compaction: undefined,
          compactionForAgent: () => null,
          commands: { execute },
          stateDirectory,
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(fired).toBe(false);
      expect(runtime.pendingCauses.get("session-test")).toBe(undefined);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("a dispatch throw persists the backoff to disk", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-backoff-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const compactIfNeeded = vi.fn(async () => {
        throw new Error("transient host error");
      });
      const session = sessionRuntime(runtime, "session-persist");
      session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };
      session.lastEstimate = 100000;
      session.contextWindow = 1000000;

      const fired = await maybeEnforceCompaction(
        payload("session-persist"),
        deps({ compaction: { compactIfNeeded }, stateDirectory }),
        runtime,
        now,
        { isIdleCaller: false },
      );
      expect(fired).toBe(false);

      const stored = await failureBackoffGet(stateDirectory, "session-persist");
      expect(stored.ok).toBe(true);
      expect(stored.ok && stored.value).toEqual({
        version: FAILURE_BACKOFF_VERSION,
        session_id: "session-persist",
        at: now,
        estimate: 100000,
      });
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("failure backoff survives a fresh process mid-cooldown", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-backoff-"));
    try {
      const before = createDshRuntime();
      const now = Date.now();
      const failing = vi.fn(async () => {
        throw new Error("transient host error");
      });
      const session = sessionRuntime(before, "session-restart");
      session.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };
      session.lastEstimate = 100000;
      session.contextWindow = 1000000;
      await maybeEnforceCompaction(
        payload("session-restart"),
        deps({ compaction: { compactIfNeeded: failing }, stateDirectory }),
        before,
        now,
        { isIdleCaller: false },
      );

      // A restart wipes memory but not the disk record: the fresh process
      // hydrates the backoff on first touch and stays suppressed instead
      // of rejoining the host's retry loop.
      const after = createDshRuntime();
      await ensureSessionHydrated(stateDirectory, after, "session-restart");
      const later = sessionRuntime(after, "session-restart");
      later.pendingCompaction = { cause: "ratio", estimate: 100000, at: now };
      later.lastEstimate = 100000;
      later.contextWindow = 1000000;
      const compactIfNeeded = vi.fn(async () => ({ ok: true }));
      const fired = await maybeEnforceCompaction(
        payload("session-restart"),
        deps({ compaction: { compactIfNeeded }, stateDirectory }),
        after,
        now,
        { isIdleCaller: false },
      );
      expect(fired).toBe(false);
      expect(compactIfNeeded).not.toHaveBeenCalled();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});

type CompactNowCapableService = CompactionService & {
  readonly compactNow: (
    agent: unknown,
    signal: AbortSignal,
    sourceCommandId: string | undefined,
  ) => Promise<unknown>;
};

function compactionServiceMock(
  compactIfNeeded: CompactionService["compactIfNeeded"],
  compactNow: CompactNowCapableService["compactNow"],
): CompactNowCapableService {
  return { compactIfNeeded, compactNow };
}

describe("Phase 3C task-complete compactNow and VCC backend detection", () => {
  test("task-complete at pre-step (isIdleCaller false) never compacts and keeps stash", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const compactNow = vi.fn(async () => ({ summarySeq: 1 }));
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };

    const fired = await maybeEnforceCompaction(
      payload(),
      deps({ compaction: compactionServiceMock(compactIfNeeded, compactNow) }),
      runtime,
      now,
      { isIdleCaller: false },
    );

    expect(fired).toBe(false);
    expect(compactIfNeeded).not.toHaveBeenCalled();
    expect(compactNow).not.toHaveBeenCalled();
    expect(session.pendingCompaction).not.toBe(null);
    expect(runtime.pendingCauses.size).toBe(0);
    expect(session.compactionInFlight).toBe(false);
  });

  test("task-complete at idle on service without compactNow falls back to /compact and never compactIfNeeded", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const sessionId = "session-no-compactnow";
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const execute = vi.fn(async () => ({
      result: {
        kind: "success",
        text: "Compacted 4 history items (~400 tokens).",
        sourceEventSeq: 20,
      },
    }));
    const session = sessionRuntime(runtime, sessionId);
    session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
    const withoutCompactNow: CompactionService = { compactIfNeeded };

    const fired = await maybeEnforceCompaction(
      payload(sessionId),
      deps({
        compaction: withoutCompactNow,
        compactionForAgent: () => withoutCompactNow,
        commands: { execute },
        commandsForAgent: () => ({ execute }),
      }),
      runtime,
      now,
      { isIdleCaller: true },
    );

    expect(fired).toBe(true);
    expect(compactIfNeeded).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(session.pendingCompaction).toBe(null);
    expect(runtime.pendingCauses.size).toBe(0);
    expect(session.compactionInFlight).toBe(false);
  });

  test("task-complete at idle calls compactNow with bound receiver and explicit undefined sourceCommandId", async () => {
    const runtime = createDshRuntime();
    const now = Date.now();
    const compactIfNeeded = vi.fn(async () => null);
    const engine = {
      compactIfNeeded,
      compactNow: vi.fn<CompactNowCapableService["compactNow"]>(() =>
        Promise.resolve({ summarySeq: 5, shadowedSeqs: [1, 2] }),
      ),
    };
    const session = sessionRuntime(runtime, "session-test");
    session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
    const callPayload = payload();
    const callSignal = (callPayload as { signal: AbortSignal }).signal;

    const service = compactionServiceMock(engine.compactIfNeeded, engine.compactNow);
    const fired = await maybeEnforceCompaction(
      callPayload,
      deps({ compaction: service }),
      runtime,
      now,
      { isIdleCaller: true },
    );

    expect(fired).toBe(true);
    expect(engine.compactNow.mock.contexts[0]).toBe(service);
    expect(engine.compactNow.mock.calls[0]?.[2]).toBeUndefined();
    expect(engine.compactNow).toHaveBeenCalledTimes(1);
    expect(engine.compactNow.mock.calls[0]?.[0]).toEqual({ session: { id: "session-test" } });
    expect(engine.compactNow.mock.calls[0]?.[1]).toBe(callSignal);
    expect(engine.compactIfNeeded).not.toHaveBeenCalled();
    expect(session.pendingCompaction).toBe(null);
    expect(runtime.pendingCauses.size).toBe(0);
    expect(session.compactionInFlight).toBe(false);
    expect(session.lastCompactionFailure).toBe(null);
  });

  test("compactNow resolving null clears stash and cause without failure backoff and returns false", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-compactnow-null-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const sessionId = "session-null";
      const compactIfNeeded = vi.fn(async () => ({ ok: true }));
      const compactNow = vi.fn(async () => null);
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
      session.lastEstimate = 40000;

      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({ compaction: compactionServiceMock(compactIfNeeded, compactNow), stateDirectory }),
        runtime,
        now,
        { isIdleCaller: true },
      );

      expect(fired).toBe(false);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(compactIfNeeded).not.toHaveBeenCalled();
      expect(session.pendingCompaction).toBe(null);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.compactionInFlight).toBe(false);
      expect(session.lastCompactionFailure).toBe(null);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value).toBeNull();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("compactNow busy keeps non-expired stash for next idle without failure backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-compactnow-busy-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const sessionId = "session-busy";
      const compactNow = vi.fn(async () => {
        throw Object.assign(new Error("agent busy"), { code: "busy" });
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };

      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({
          compaction: compactionServiceMock(
            vi.fn(async () => null),
            compactNow,
          ),
          stateDirectory,
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );

      expect(fired).toBe(false);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(session.pendingCompaction).not.toBe(null);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.compactionInFlight).toBe(false);
      expect(session.lastCompactionFailure).toBe(null);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value).toBeNull();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("compactNow cancelled or outer signal abort clears stash without failure backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-compactnow-cancel-"));
    try {
      for (const mode of ["cancelled-code", "signal-aborted"] as const) {
        const runtime = createDshRuntime();
        const now = Date.now();
        const sessionId = `session-${mode}`;
        const controller = new AbortController();
        const compactNow = vi.fn(async () => {
          if (mode === "signal-aborted") controller.abort();
          throw Object.assign(new Error("cancelled"), { code: "cancelled" });
        });
        const session = sessionRuntime(runtime, sessionId);
        session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };

        const fired = await maybeEnforceCompaction(
          { agent: { session: { id: sessionId } }, signal: controller.signal },
          deps({
            compaction: compactionServiceMock(
              vi.fn(async () => null),
              compactNow,
            ),
            stateDirectory,
          }),
          runtime,
          now,
          { isIdleCaller: true },
        );

        expect(fired).toBe(false);
        expect(compactNow).toHaveBeenCalledTimes(1);
        expect(session.pendingCompaction).toBe(null);
        expect(runtime.pendingCauses.size).toBe(0);
        expect(session.lastCompactionFailure).toBe(null);
        const stored = await failureBackoffGet(stateDirectory, sessionId);
        expect(stored.ok && stored.value).toBeNull();
      }
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("compactNow real fault (summary/commit) arms failure backoff and clears stash", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-compactnow-fault-"));
    try {
      const runtime = createDshRuntime();
      const now = Date.now();
      const sessionId = "session-fault";
      const compactNow = vi.fn(async () => {
        throw Object.assign(new Error("summary model failed"), { code: "summary" });
      });
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
      session.lastEstimate = 40000;

      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({
          compaction: compactionServiceMock(
            vi.fn(async () => null),
            compactNow,
          ),
          stateDirectory,
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );

      expect(fired).toBe(false);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(session.pendingCompaction).toBe(null);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.compactionInFlight).toBe(false);
      expect(session.lastCompactionFailure).toEqual({ at: now, estimate: 40000 });
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value?.estimate).toBe(40000);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("isDshVccCompactionService matches only declared compaction-vcc SETTINGS_NAMESPACE and never throws", () => {
    class FakeVccEngine {
      static SETTINGS_NAMESPACE = "compaction-vcc";
    }
    class FakeBasicEngine {
      static SETTINGS_NAMESPACE = "compaction-basic";
    }
    expect(
      isDshVccCompactionService({ constructor: { SETTINGS_NAMESPACE: "compaction-vcc" } }),
    ).toBe(true);
    expect(isDshVccCompactionService(new FakeVccEngine())).toBe(true);
    expect(isDshVccCompactionService(new FakeBasicEngine())).toBe(false);
    expect(isDshVccCompactionService({ compactIfNeeded: () => null })).toBe(false);
    expect(isDshVccCompactionService(null)).toBe(false);
    expect(isDshVccCompactionService(undefined)).toBe(false);
    expect(isDshVccCompactionService({ constructor: null })).toBe(false);
    const hostileGetter = Object.defineProperty({}, "constructor", {
      get: () => {
        throw new Error("hostile constructor getter");
      },
    });
    expect(isDshVccCompactionService(hostileGetter)).toBe(false);
    expect(isDshVccCompactionService(Object.create(null))).toBe(false);
    const throwingProxy = new Proxy(
      {},
      {
        get: () => {
          throw new Error("proxy trap failure");
        },
      },
    );
    expect(isDshVccCompactionService(throwingProxy)).toBe(false);
    const hostileNamespaceCtor = Object.defineProperty({}, "constructor", {
      value: Object.defineProperty({}, "SETTINGS_NAMESPACE", {
        get: () => {
          throw new Error("settings namespace getter failure");
        },
      }),
    });
    expect(isDshVccCompactionService(hostileNamespaceCtor)).toBe(false);
  });

  test("agent/pre-step records vccBackendSeen from compaction service even when config disabled", async () => {
    class FakeVccEngine {
      static SETTINGS_NAMESPACE = "compaction-vcc";
      compactIfNeeded = vi.fn(async () => null);
    }
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const context = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(event, handler);
      },
    };
    const runtime = createDshRuntime();
    const disabledDeps: PreStepDeps = {
      ...deps({ config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: false } }),
      compactionForAgent: agent =>
        (agent as { useVcc?: boolean }).useVcc === true ? new FakeVccEngine() : null,
    };
    registerLoopEnforcement(context as unknown as Context, disabledDeps, runtime);
    const preStep = handlers.get("agent/pre-step");
    expect(preStep).toBeDefined();
    const next = vi.fn(async () => ({ kind: "continue" }) as never);

    await preStep?.(
      { agent: { session: { id: "s-vcc" }, useVcc: true }, signal: new AbortController().signal },
      next,
    );
    await preStep?.(
      {
        agent: { session: { id: "s-plain" }, useVcc: false },
        signal: new AbortController().signal,
      },
      next,
    );

    expect(sessionRuntime(runtime, "s-vcc").vccBackendSeen).toBe(true);
    expect(sessionRuntime(runtime, "s-plain").vccBackendSeen).toBe(false);
  });

  test("registerSessionObservers plus registerLoopEnforcement chain triggerStashInFlight into idle compactNow", async () => {
    type TurnEndGate = { resolve: (value: unknown) => void };
    const gateRef: { current: TurnEndGate | null } = { current: null };
    const gatePromise = new Promise<unknown>(resolve => {
      gateRef.current = { resolve };
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const context = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(event, handler);
      },
    };
    const runtime = createDshRuntime();
    const sessionId = "s-chain";
    const compactNow = vi.fn(async () => ({ summarySeq: 3 }));
    const compactIfNeeded = vi.fn(async () => ({ ok: true }));
    const enabledConfig = {
      ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
      enabled: true,
      ratio: 0.9,
      compactOnComplete: true,
      compactFloorTokens: 1000,
    };
    const meter = {
      measure: () => ({ totalTokens: 50000 }),
      contextPressure: () => ({ contextWindow: 100000 }),
    };
    const baseDeps = {
      config: enabledConfig,
      stateDirectory: "/tmp/vcc-brain-dsh-chain-test",
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
    };
    let turnEndCalls = 0;
    registerSessionObservers(
      context as unknown as Context,
      {
        ...baseDeps,
        tokenMeter: meter,
        resolveConfig: async () => {
          turnEndCalls += 1;
          if (turnEndCalls === 1) await gatePromise;
          return enabledConfig;
        },
      },
      runtime,
      null,
    );
    registerLoopEnforcement(
      context as unknown as Context,
      {
        ...baseDeps,
        compaction: compactionServiceMock(compactIfNeeded, compactNow),
      },
      runtime,
    );

    const sessionEvent = handlers.get("session/event");
    const statusHandler = handlers.get("agent/status");
    const agent = { session: { id: sessionId } };
    sessionEvent?.(
      { id: sessionId },
      { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
    );
    const tracked = sessionRuntime(runtime, sessionId).triggerStashInFlight;
    expect(tracked).toBeInstanceOf(Promise);

    statusHandler?.({ agent, status: "idle" });
    await Promise.resolve();
    await Promise.resolve();
    expect(compactNow).not.toHaveBeenCalled();

    gateRef.current?.resolve(enabledConfig);
    await tracked;
    await vi.waitFor(() => expect(compactNow).toHaveBeenCalledTimes(1));
    expect(compactIfNeeded).not.toHaveBeenCalled();
    expect(sessionRuntime(runtime, sessionId).pendingCompaction).toBe(null);
    expect(sessionRuntime(runtime, sessionId).triggerStashInFlight).toBeNull();
  });

  test("apply reaches isolate-realm VCC engine via agentPresets.serviceFor and compacts at idle", async () => {
    const globalRecord = globalThis as Record<string, unknown>;
    const priorShared = globalRecord.__vccBrainDshRuntime;
    delete globalRecord.__vccBrainDshRuntime;
    const projectDirectory = await mkdtemp(join(tmpdir(), "dsh-apply-iso-"));
    try {
      coreMocks.loadMemorySnapshot.mockResolvedValue({ ok: true });
      coreMocks.renderPreamble.mockReturnValue({
        loaded: true,
        initialized: true,
        content: "brain preamble",
      });

      const compactIfNeeded = vi.fn(async () => null);
      const compactNow = vi.fn(async () => ({ summarySeq: 9, shadowedSeqs: [1, 2] }));
      class IsolateVccEngine {
        static SETTINGS_NAMESPACE = "compaction-vcc";
        compactIfNeeded = compactIfNeeded;
        compactNow = compactNow;
      }
      const vccEngine = new IsolateVccEngine();
      const serviceFor = vi.fn((_agent: unknown, name: string) =>
        name === "compaction" ? vccEngine : undefined,
      );
      const agentPresets = { serviceFor };
      const meter = {
        measure: () => ({ totalTokens: 90000 }),
        contextPressure: () => ({ contextWindow: 100000 }),
      };
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const context = {
        inject: vi.fn(),
        on: (event: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(event, handler);
        },
        get: (name: string) => (name === "agentPresets" ? agentPresets : undefined),
        logger: { warn: vi.fn(), info: vi.fn() },
      };

      apply(context as unknown as Context, {
        contextManagement: {
          enabled: true,
          ratio: 0.8,
          hardCapTokens: 950000,
          compactOnComplete: true,
          compactFloorTokens: 1000,
        },
      });
      const runtime = globalRecord.__vccBrainDshRuntime as DshRuntime;
      expect(runtime).toBeDefined();

      const sessionId = "iso-session";
      const session = { id: sessionId };
      const agent = {
        session: { id: sessionId, header: { cwd: projectDirectory } },
        ctx: { get: (name: string) => (name === "tokenMeter" ? meter : undefined) },
      };

      const assemble = handlers.get("system-prompt/assemble");
      await assemble?.({ sections: [] }, { agent }, async () => ({ sections: [] }));

      const agentCreated = handlers.get("agent/created");
      agentCreated?.({ agent });
      const preStep = handlers.get("agent/pre-step");
      await preStep?.(
        { agent, signal: new AbortController().signal },
        async () => ({ kind: "continue" }) as never,
      );
      expect(sessionRuntime(runtime, sessionId).vccBackendSeen).toBe(true);

      const sessionEvent = handlers.get("session/event");
      sessionEvent?.(session, {
        type: "turn/end",
        data: { turn: 1, reason: { kind: "completed" } },
      });
      const pendingStash = sessionRuntime(runtime, sessionId).triggerStashInFlight;
      expect(pendingStash).toBeInstanceOf(Promise);
      await pendingStash;
      expect(sessionRuntime(runtime, sessionId).pendingCompaction?.cause).toBe("task-complete");
      expect(sessionRuntime(runtime, sessionId).triggerStashInFlight).toBeNull();

      const statusHandler = handlers.get("agent/status");
      statusHandler?.({ agent, status: "idle" });
      await vi.waitFor(() => expect(compactNow).toHaveBeenCalledTimes(1));
      expect(compactIfNeeded).not.toHaveBeenCalled();
      expect(serviceFor).toHaveBeenCalled();
      expect(sessionRuntime(runtime, sessionId).pendingCompaction).toBe(null);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(sessionRuntime(runtime, sessionId).compactionInFlight).toBe(false);
    } finally {
      coreMocks.loadMemorySnapshot.mockReset();
      coreMocks.renderPreamble.mockReset();
      if (priorShared === undefined) {
        delete globalRecord.__vccBrainDshRuntime;
      } else {
        globalRecord.__vccBrainDshRuntime = priorShared;
      }
      await rm(projectDirectory, { recursive: true, force: true });
    }
  });
});

describe("DSH compaction failure parity and preset-engine affinity", () => {
  test("stale generation fault rejection never wipes newer generation stash, fired, or writes backoff", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-stale-fault-"));
    try {
      let current = true;
      const runtime = createDshRuntime();
      const sessionId = "session-stale-fault";
      const now = Date.now();
      const session = sessionRuntime(runtime, sessionId);
      const attemptPending = { cause: "task-complete" as const, estimate: 40000, at: now };
      session.pendingCompaction = attemptPending;
      session.triggerState = { fired: { "task-complete": 40000 } };
      session.lastEstimate = 40000;
      const compactNow = vi.fn(async () => {
        // Reload happens while compactNow is in flight; generation B shares
        // the global runtime and stashes the unchanged surface at 40,000.
        current = false;
        session.pendingCompaction = {
          cause: "task-complete",
          estimate: 40000,
          at: now + 50,
        };
        session.triggerState = { fired: { "task-complete": 40000 } };
        throw Object.assign(new Error("commit failed"), { code: "commit" });
      });
      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({
          stateDirectory,
          isCurrent: () => current,
          compaction: compactionServiceMock(
            vi.fn(async () => null),
            compactNow,
          ),
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(fired).toBe(false);
      expect(session.pendingCompaction?.at).toBe(now + 50);
      expect(session.triggerState.fired["task-complete"]).toBe(40000);
      expect(session.lastCompactionFailure).toBe(null);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value).toBeNull();
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("non-shrink summary refusal records no failure backoff and dedups live retries", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-nonshrink-"));
    try {
      const runtime = createDshRuntime();
      const sessionId = "session-nonshrink";
      const now = Date.now();
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 47781, at: now };
      session.triggerState = { fired: { "task-complete": 47781 } };
      session.lastEstimate = 47781;
      const nonShrinkError = Object.assign(
        new Error("manual compaction could not produce a smaller checkpoint"),
        {
          code: "summary",
          cause: new Error(
            "compiled checkpoint is not smaller than the shadowed content (676 estimated framed tokens >= 490)",
          ),
        },
      );
      const compactNow = vi.fn(async () => {
        throw nonShrinkError;
      });
      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({
          stateDirectory,
          compaction: compactionServiceMock(
            vi.fn(async () => null),
            compactNow,
          ),
        }),
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(fired).toBe(false);
      expect(compactNow).toHaveBeenCalledTimes(1);
      expect(session.pendingCompaction).toBe(null);
      expect(runtime.pendingCauses.size).toBe(0);
      expect(session.lastCompactionFailure).toBe(null);
      const stored = await failureBackoffGet(stateDirectory, sessionId);
      expect(stored.ok && stored.value).toBeNull();
      expect(session.triggerState.fired["task-complete"]).toBe(47781);

      await dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } },
        {
          config: { ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG, enabled: true },
          stateDirectory,
          isBrainAvailable: () => true,
          reportReceiptFailure: () => undefined,
          tokenMeter: {
            measure: () => ({ totalTokens: 48000 }),
            contextPressure: () => ({ contextWindow: 200000 }),
          },
        },
        runtime,
      );
      expect(session.pendingCompaction).toBe(null);
      expect(compactNow).toHaveBeenCalledTimes(1);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  test("genuine faults roll back the stashed fired stamp and stay bounded by backoff live and hydrated", async () => {
    for (const faultCode of ["summary", "commit", "persistence"]) {
      const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-fault-rollback-"));
      try {
        const runtime = createDshRuntime();
        const sessionId = `session-fault-${faultCode}`;
        const now = Date.now();
        const session = sessionRuntime(runtime, sessionId);
        session.pendingCompaction = { cause: "task-complete", estimate: 40000, at: now };
        session.triggerState = { fired: { "task-complete": 40000 } };
        session.lastEstimate = 40000;
        const compactNow = vi.fn(async () => {
          throw Object.assign(new Error(`${faultCode} failed`), { code: faultCode });
        });
        const fired = await maybeEnforceCompaction(
          payload(sessionId),
          deps({
            stateDirectory,
            compaction: compactionServiceMock(
              vi.fn(async () => null),
              compactNow,
            ),
          }),
          runtime,
          now,
          { isIdleCaller: true },
        );
        expect(fired).toBe(false);
        expect(session.triggerState.fired["task-complete"]).toBeUndefined();
        expect(session.lastCompactionFailure).toEqual({ at: now, estimate: 40000 });

        session.pendingCompaction = { cause: "task-complete", estimate: 40500, at: now + 1 };
        const second = await maybeEnforceCompaction(
          payload(sessionId),
          deps({
            stateDirectory,
            compaction: compactionServiceMock(
              vi.fn(async () => null),
              compactNow,
            ),
          }),
          runtime,
          now + 1,
          { isIdleCaller: true },
        );
        expect(second).toBe(false);
        expect(compactNow).toHaveBeenCalledTimes(1);

        const freshRuntime = createDshRuntime();
        await ensureSessionHydrated(stateDirectory, freshRuntime, sessionId);
        const freshSession = sessionRuntime(freshRuntime, sessionId);
        expect(freshSession.lastCompactionFailure).toEqual({ at: now, estimate: 40000 });
        expect(freshSession.triggerState.fired["task-complete"]).toBeUndefined();
        freshSession.pendingCompaction = { cause: "task-complete", estimate: 40500, at: now + 2 };
        const third = await maybeEnforceCompaction(
          payload(sessionId),
          deps({
            stateDirectory,
            compaction: compactionServiceMock(
              vi.fn(async () => null),
              compactNow,
            ),
          }),
          freshRuntime,
          now + 2,
          { isIdleCaller: true },
        );
        expect(third).toBe(false);
        expect(compactNow).toHaveBeenCalledTimes(1);
      } finally {
        await rm(stateDirectory, { recursive: true, force: true });
      }
    }
  });

  test("maybeEnforceCompaction honors taskCompleteCompactionForAgent policy results", async () => {
    for (const kind of ["no-preset-engine", "service-not-ready"] as const) {
      const runtime = createDshRuntime();
      const sessionId = `session-policy-${kind}`;
      const now = Date.now();
      const session = sessionRuntime(runtime, sessionId);
      session.pendingCompaction = { cause: "task-complete", estimate: 90000, at: now };
      session.triggerState = { fired: { "task-complete": 90000 } };
      session.lastEstimate = 90000;
      const rootCompactNow = vi.fn(async () => ({ summarySeq: 1 }));
      const commandExecute = vi.fn(async () => ({ result: { kind: "success" } }));
      const fired = await maybeEnforceCompaction(
        payload(sessionId),
        deps({
          compaction: compactionServiceMock(
            vi.fn(async () => null),
            rootCompactNow,
          ),
          commands: { execute: commandExecute },
          taskCompleteCompactionForAgent: async () => ({ kind }),
        } as never),
        runtime,
        now,
        { isIdleCaller: true },
      );
      expect(fired).toBe(false);
      expect(rootCompactNow).not.toHaveBeenCalled();
      expect(commandExecute).not.toHaveBeenCalled();
      if (kind === "no-preset-engine") {
        expect(session.pendingCompaction).toBe(null);
        expect(session.triggerState.fired["task-complete"]).toBeUndefined();
      } else {
        expect(session.pendingCompaction).not.toBe(null);
      }
      expect(session.lastCompactionFailure).toBe(null);
    }
  });

  test("apply preset affinity never borrows root engine for no-engine presets and waits for preset isolate engines", async () => {
    for (const scenario of [
      { presetId: "odf-reviewer", expectSkip: true },
      { presetId: "standard", expectSkip: false },
    ] as const) {
      const globalRecord = globalThis as Record<string, unknown>;
      const priorShared = globalRecord.__vccBrainDshRuntime;
      delete globalRecord.__vccBrainDshRuntime;
      const projectDirectory = await mkdtemp(join(tmpdir(), "dsh-preset-affinity-"));
      try {
        coreMocks.loadMemorySnapshot.mockResolvedValue({ ok: true });
        coreMocks.renderPreamble.mockReturnValue({
          loaded: true,
          initialized: true,
          content: "brain preamble",
        });

        const rootCompactNow = vi.fn(async () => ({ summarySeq: 99 }));
        const presetCompactNow = vi.fn(async () => ({ summarySeq: 1 }));
        const rootEngine = { compactIfNeeded: vi.fn(async () => null), compactNow: rootCompactNow };
        const presetEngine = {
          compactIfNeeded: vi.fn(async () => null),
          compactNow: presetCompactNow,
        };
        let presetReady = false;
        const serviceFor = vi.fn((_agent: unknown, name: string) =>
          name === "compaction" && presetReady ? presetEngine : undefined,
        );
        const agentPresets = {
          serviceFor,
          composedPreset: () => scenario.presetId,
          compositionInventory: async () => [
            {
              id: "odf-reviewer",
              rows: [{ entryId: "bash", moduleName: "@deepseek-ai/dsh-tool-bash", enabled: true }],
            },
            {
              id: "standard",
              rows: [
                { entryId: "compaction-basic", moduleName: "dsh-compaction-vcc", enabled: true },
              ],
            },
          ],
        };
        const meter = {
          measure: () => ({ totalTokens: 90000 }),
          contextPressure: () => ({ contextWindow: 200000 }),
        };
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const context = {
          inject: vi.fn((names: readonly string[], callback: (scoped: unknown) => void) => {
            if (Array.isArray(names) && names.length === 1 && names[0] === "compaction") {
              callback({ compaction: rootEngine });
            }
          }),
          on: (event: string, handler: (...args: unknown[]) => unknown) => {
            handlers.set(event, handler);
          },
          get: (name: string) => (name === "agentPresets" ? agentPresets : undefined),
          logger: { warn: vi.fn(), info: vi.fn() },
        };

        apply(context as unknown as Context, {
          contextManagement: {
            enabled: true,
            ratio: 0.8,
            hardCapTokens: 950000,
            compactOnComplete: true,
            compactFloorTokens: 1000,
          },
        });
        const runtime = globalRecord.__vccBrainDshRuntime as DshRuntime;
        expect(runtime).toBeDefined();

        const sessionId = `affinity-${scenario.presetId}`;
        const rawSession = { id: sessionId };
        const agent = {
          session: { id: sessionId, header: { cwd: projectDirectory } },
          ctx: { get: (name: string) => (name === "tokenMeter" ? meter : undefined) },
        };

        const assemble = handlers.get("system-prompt/assemble");
        await assemble?.({ sections: [] }, { agent }, async () => ({ sections: [] }));
        handlers.get("agent/created")?.({ agent });
        await handlers.get("agent/pre-step")?.(
          { agent, signal: new AbortController().signal },
          async () => ({ kind: "continue" }) as never,
        );

        handlers.get("session/event")?.(rawSession, {
          type: "turn/end",
          data: { turn: 1, reason: { kind: "completed" } },
        });
        await sessionRuntime(runtime, sessionId).triggerStashInFlight;
        expect(sessionRuntime(runtime, sessionId).pendingCompaction?.cause).toBe("task-complete");

        const statusHandler = handlers.get("agent/status");
        statusHandler?.({ agent, status: "idle" });
        if (scenario.expectSkip) {
          await vi.waitFor(() =>
            expect(sessionRuntime(runtime, sessionId).pendingCompaction).toBe(null),
          );
          expect(rootCompactNow).not.toHaveBeenCalled();
          expect(presetCompactNow).not.toHaveBeenCalled();
          expect(
            sessionRuntime(runtime, sessionId).triggerState.fired["task-complete"],
          ).toBeUndefined();
          expect(sessionRuntime(runtime, sessionId).lastCompactionFailure).toBe(null);
        } else {
          await new Promise(resolve => setTimeout(resolve, 80));
          expect(rootCompactNow).not.toHaveBeenCalled();
          expect(sessionRuntime(runtime, sessionId).pendingCompaction?.cause).toBe("task-complete");
          presetReady = true;
          statusHandler?.({ agent, status: "idle" });
          await vi.waitFor(() => expect(presetCompactNow).toHaveBeenCalledTimes(1));
          expect(rootCompactNow).not.toHaveBeenCalled();
        }
      } finally {
        coreMocks.loadMemorySnapshot.mockReset();
        coreMocks.renderPreamble.mockReset();
        if (priorShared === undefined) {
          delete globalRecord.__vccBrainDshRuntime;
        } else {
          globalRecord.__vccBrainDshRuntime = priorShared;
        }
        await rm(projectDirectory, { recursive: true, force: true });
      }
    }
  });
});
