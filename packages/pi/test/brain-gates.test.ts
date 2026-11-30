import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { maybeTrimPiContext } from "../src/context-handler.ts";
import {
  createPiSessionRuntime,
  setPiBrainAvailable,
  type PiSessionRuntime,
} from "../src/session-runtime.ts";

let home = "";
let sessionDir = "";
let runtime: PiSessionRuntime;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pi-gates-home-"));
  sessionDir = await mkdtemp(join(tmpdir(), "pi-gates-session-"));
  runtime = createPiSessionRuntime();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(sessionDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function enable() {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(
    join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true } } }),
  );
  vi.stubEnv("HOME", home);
}

function gateContext(tokens: number | null) {
  return {
    hasUI: false,
    getContextUsage: () => ({ tokens, contextWindow: 100000, percent: 95 }),
    sessionManager: {
      getSessionId: () => "gate-session",
      getSessionDir: () => sessionDir,
    },
  };
}

function bigToolResult() {
  return [
    {
      role: "toolResult",
      toolCallId: "call-1",
      content: [{ type: "text", text: `output ${"x".repeat(5000)}` }],
      isError: false,
    },
  ];
}

function receiptPath(): string {
  return join(sessionDir, "vcc-brain", "receipts", "gate-session.log");
}

describe("context-management Brain gates", () => {
  test("trim refuses without an initialized Brain and receipts exactly once", async () => {
    await enable();
    // Five messages defeat the default keep window: only the Brain gate can
    // explain the absence of omission below.
    const first = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await maybeTrimPiContext(first as never, gateContext(95000) as never, runtime, undefined);
    expect(JSON.stringify(first)).not.toContain("omitted-");
    const refused = await readFile(receiptPath(), "utf8");
    expect(refused).toContain('"kind":"refusal"');
    expect(refused).toContain('"reason":"brain-unavailable"');
    // A second gated pass adds no second receipt line.
    await maybeTrimPiContext(
      bigToolResult() as never,
      gateContext(95000) as never,
      runtime,
      undefined,
    );
    const again = await readFile(receiptPath(), "utf8");
    expect(again).toBe(refused);
  });

  test("a past-process refusal is hydrated, never written twice", async () => {
    await enable();
    const { appendReceipt } = await import("@jwitmann/vcc-brain-core/context/receipts");
    const { piStateRoots } = await import("../src/context-handler.ts");
    await appendReceipt(piStateRoots(sessionDir).receiptRoot, "gate-session", {
      kind: "refusal",
      at: new Date().toISOString(),
      reason: "brain-unavailable",
    });
    // Fresh runtime (new process), Brain still unavailable: the hydrated
    // refusal mark suppresses the second receipt line.
    runtime = createPiSessionRuntime();
    const messages = [bigToolResult()];
    await maybeTrimPiContext(messages as never, gateContext(95000) as never, runtime, undefined);
    const log = await readFile(receiptPath(), "utf8");
    expect(log.trim().split("\n")).toHaveLength(1);
  });

  test("trim proceeds once the Brain is marked available", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    // The default keep window retains the last three tool results, so five
    // messages leave the oldest two eligible for omission.
    const messages = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await maybeTrimPiContext(messages as never, gateContext(95000) as never, runtime, undefined);
    expect(JSON.stringify(messages)).toContain("omitted-");
  });

  test("trim stays off below the pressure threshold", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    const messages = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await maybeTrimPiContext(messages as never, gateContext(10000) as never, runtime, undefined);
    expect(JSON.stringify(messages)).not.toContain("omitted-");
  });

  test("trim stays off when usage is unknown", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    const messages = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await maybeTrimPiContext(messages as never, gateContext(null) as never, runtime, undefined);
    expect(JSON.stringify(messages)).not.toContain("omitted-");
  });

  test("trim receipts carry the pre-trim estimate, not the reduction", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    const messages = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await maybeTrimPiContext(messages as never, gateContext(95000) as never, runtime, undefined);
    const receipt = await readFile(receiptPath(), "utf8");
    const line = JSON.parse(receipt.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    // `tokens` replays as the fired marker on hydration; it must be the
    // estimate the pressure decision ran on, not what this pass removed.
    expect(line.tokens).toBe(95000);
    expect(line.removed).toBeLessThan(95000);
    expect(line.trigger).toBe("ratio");
  });

  test("concurrent gated passes serialize without corrupting the store", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    // Five tool results defeat the default keep window, so both passes trim.
    const first = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    const second = [
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
      bigToolResult(),
    ].flat();
    await Promise.all([
      maybeTrimPiContext(first as never, gateContext(95000) as never, runtime, undefined),
      maybeTrimPiContext(second as never, gateContext(95000) as never, runtime, undefined),
    ]);
    // Both passes resolve and both insert omission notices; the shared
    // omission index stays readable through the recovery tool path.
    expect(JSON.stringify(first)).toContain("omitted-");
    expect(JSON.stringify(second)).toContain("omitted-");
    const { readOmission } = await import("@jwitmann/vcc-brain-core/context/store");
    const omittedRoot = join(sessionDir, "vcc-brain", "omitted");
    const ids = [...JSON.stringify(first).matchAll(/omitted-\d+/g)].map(match => match[0]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of [...new Set(ids)].slice(0, 2)) {
      const payload = await readOmission(omittedRoot, "gate-session", id);
      expect(payload.ok && payload.value).toContain("output ");
    }
  });
});
