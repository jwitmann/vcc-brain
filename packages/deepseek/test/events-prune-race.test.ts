import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { describe, expect, test, vi } from "vitest";

import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from "../src/config.ts";
import { dispatchSessionEvent, type EventsDeps } from "../src/events.ts";
import { createDshRuntime, sessionRuntime } from "../src/runtime.ts";

const pruneReceiptGate = vi.hoisted(() => ({
  armed: false,
  entered: null as (() => void) | null,
  release: null as (() => void) | null,
}));

function releasePruneReceiptGate(): void {
  const release = pruneReceiptGate.release;
  release?.();
}

vi.mock("@jwitmann/vcc-brain-core/context/receipts", async importOriginal => {
  const actual = await importOriginal<typeof import("@jwitmann/vcc-brain-core/context/receipts")>();
  return {
    ...actual,
    appendReceipt: async (
      directory: string,
      sessionId: string,
      receipt: Parameters<typeof actual.appendReceipt>[2],
    ) => {
      if (pruneReceiptGate.armed && receipt.kind === "prune") {
        pruneReceiptGate.armed = false;
        await new Promise<void>(resolve => {
          pruneReceiptGate.release = resolve;
          pruneReceiptGate.entered?.();
        });
      }
      return actual.appendReceipt(directory, sessionId, receipt);
    },
  };
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  const box: { resolve: (() => void) | null } = { resolve: null };
  const promise = new Promise<void>(resolve => {
    box.resolve = resolve;
  });
  return {
    promise,
    resolve: () => {
      box.resolve?.();
    },
  };
}

describe("handleTurnEnd prune/commit atomicity across receipt I/O", () => {
  test("a compaction cut landing while the prune receipt is in flight is never overwritten by stale pre-cut state", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "dsh-prune-race-"));
    const runtime = createDshRuntime();
    const sessionId = "prune-ev-race";
    const entered = deferred();
    pruneReceiptGate.armed = true;
    pruneReceiptGate.entered = entered.resolve;
    pruneReceiptGate.release = null;
    const inFlight: { current: Promise<void> | null } = { current: null };

    try {
      let currentTokens = 150000;
      const deps: EventsDeps = {
        stateDirectory,
        isBrainAvailable: () => true,
        reportReceiptFailure: vi.fn(),
        tokenMeter: {
          measure: () => ({ totalTokens: currentTokens }),
          contextPressure: () => ({ contextWindow: 200000 }),
        },
        config: {
          ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
          enabled: true,
          ratio: 0.6,
          hardCapTokens: 950000,
          compactOnComplete: false,
          compactFloorTokens: 1000,
          pruneToolResults: true,
          pruneThresholdRatio: 0.4,
          pruneFloorTokens: 16000,
        },
        toolResultPruner: {
          pruneSession: () => {
            currentTokens = 125000;
            return {
              pruned: [
                {
                  originalSeq: 2,
                  replacementSeq: 9,
                  callId: "c1",
                  charsBefore: 20000,
                  charsAfter: 1000,
                },
              ],
              charsRemoved: 19000,
            };
          },
        },
      };

      const turnEnd = dispatchSessionEvent(
        { id: sessionId },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
        deps,
        runtime,
      );
      inFlight.current = turnEnd;
      await entered.promise;

      // An external/manual compaction cut lands while the prune receipt write
      // is still awaiting disk I/O, relieving pressure below ratio (120k).
      currentTokens = 40000;
      await dispatchSessionEvent(
        { id: sessionId },
        { type: "compaction/end", data: { summarySeq: 8 } },
        deps,
        runtime,
      );

      releasePruneReceiptGate();
      await turnEnd;

      const session = sessionRuntime(runtime, sessionId);
      expect(session.lastEstimate).toBe(40000);
      expect(session.pendingCompaction).toBe(null);

      // The pruning pass did replace a durable tool result before the cut, so
      // its audit receipt is still recorded once.
      const receipts = await readReceipts(join(stateDirectory, "context-log"), sessionId);
      expect(receipts.ok).toBe(true);
      const pruneReceipts = receipts.ok
        ? receipts.value.filter(receipt => receipt.kind === "prune")
        : [];
      expect(pruneReceipts).toEqual([
        {
          kind: "prune",
          trigger: "threshold",
          at: expect.any(String),
          tokens: 150000,
          removed: 25000,
          pruned: 1,
          charsRemoved: 19000,
        },
      ]);
    } finally {
      releasePruneReceiptGate();
      await inFlight.current?.catch(() => undefined);
      pruneReceiptGate.entered = null;
      pruneReceiptGate.release = null;
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
});
