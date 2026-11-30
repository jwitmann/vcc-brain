import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { piCompactionCause, registerPiCompactionShaping } from "../src/compaction-shaping.ts";

describe("piCompactionCause", () => {
  test("maps Pi reasons onto receipt causes", () => {
    expect(piCompactionCause("manual")).toBe("manual");
    expect(piCompactionCause("threshold")).toBe("ratio");
    expect(piCompactionCause("overflow")).toBe("hard-cap");
  });
});

describe("registerPiCompactionShaping", () => {
  let dir = "";
  let home = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-shape-"));
    home = await mkdtemp(join(tmpdir(), "pi-home-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function extension() {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    registerPiCompactionShaping({
      on: (event: string, handler: (...args: never[]) => unknown) => handlers.set(event, handler),
    } as unknown as ExtensionAPI);
    return handlers;
  }

  function shapeContext() {
    return {
      hasUI: false,
      sessionManager: {
        getSessionId: () => "shape-session",
        getSessionDir: () => dir,
      },
      ui: { setStatus: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, t: string) => t } },
    };
  }

  function compactEvent() {
    return {
      type: "session_compact",
      compactionEntry: { tokensBefore: 12000 },
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    };
  }

  async function enable() {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true } } }),
    );
    vi.stubEnv("HOME", home);
  }

  test("stays silent when context management is disabled", async () => {
    vi.stubEnv("HOME", home);
    const handlers = extension();
    const handler = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const result = await handler(compactEvent(), shapeContext());
    expect(result).toBe(undefined);
  });

  test("records an unknown-engine compact receipt when enabled", async () => {
    await enable();
    const handlers = extension();
    const handler = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await handler(compactEvent(), shapeContext());
    const receipt = await readFile(join(dir, "vcc-brain", "receipts", "shape-session.log"), "utf8");
    expect(receipt).toContain('"engine":"unknown"');
    expect(receipt).toContain('"trigger":"ratio"');
    expect(receipt).toContain('"summarized":12000');
  });
});
