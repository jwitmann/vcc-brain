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

function gateContext() {
  return {
    hasUI: false,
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
    await maybeTrimPiContext(first as never, gateContext() as never, runtime);
    expect(JSON.stringify(first)).not.toContain("omitted-");
    const refused = await readFile(receiptPath(), "utf8");
    expect(refused).toContain('"kind":"refusal"');
    expect(refused).toContain('"reason":"brain-unavailable"');
    // A second gated pass adds no second receipt line.
    await maybeTrimPiContext(bigToolResult() as never, gateContext() as never, runtime);
    const again = await readFile(receiptPath(), "utf8");
    expect(again).toBe(refused);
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
    await maybeTrimPiContext(messages as never, gateContext() as never, runtime);
    expect(JSON.stringify(messages)).toContain("omitted-");
  });

  test("concurrent gated passes serialize without corrupting the store", async () => {
    await enable();
    setPiBrainAvailable(runtime, "gate-session", true);
    const first = bigToolResult();
    const second = bigToolResult();
    await Promise.all([
      maybeTrimPiContext(first as never, gateContext() as never, runtime),
      maybeTrimPiContext(second as never, gateContext() as never, runtime),
    ]);
    // Both passes resolve; the shared snapshot and omission index stay whole.
    const snapshot = await readFile(
      join(sessionDir, "vcc-brain", "context-snapshot", "gate-session.json"),
      "utf8",
    );
    expect(JSON.parse(snapshot).count).toBeGreaterThan(0);
  });
});
