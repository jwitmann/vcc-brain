import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

import { runHelperBinary } from "./helper-binary.ts";

function markerRunning(marker: string): boolean {
  const output = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
  return output.split("\n").some(line => line.includes(marker) && !line.includes("ps -eo"));
}

// Unmocked subprocess proof: a real child trapping and ignoring SIGTERM is
// still reaped after cancellation because runHelperBinary's SIGKILL backstop
// fires even after execFile's built-in signal abort resolves the caller.
test("real SIGTERM-ignoring child is SIGKILLed after abort and does not linger", async () => {
  const previous = process.env.VCC_BRAIN_HELPER_BIN;
  process.env.VCC_BRAIN_HELPER_BIN = process.execPath;
  const marker = `vcc-brain-kill-backstop-${process.pid}`;
  const script = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); // ${marker}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  try {
    const result = await runHelperBinary(["-e", script], { signal: controller.signal });
    expect(result.cancelled).toBe(true);
    expect(result.output).toContain("cancelled");
    let alive = true;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      alive = markerRunning(marker);
      if (!alive) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(alive).toBe(false);
  } finally {
    clearTimeout(timer);
    if (previous === undefined) {
      delete process.env.VCC_BRAIN_HELPER_BIN;
    } else {
      process.env.VCC_BRAIN_HELPER_BIN = previous;
    }
  }
}, 20_000);
