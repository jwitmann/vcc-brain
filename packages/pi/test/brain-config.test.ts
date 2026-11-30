import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  DEFAULT_PI_BRAIN_UPDATES_CONFIG,
  DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
  loadPiBrainConfigs,
  parsePiBrainUpdatesBlock,
  parsePiPreambleRefreshBlock,
} from "../src/brain-config.ts";

let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pi-brain-config-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeSettings(value: unknown) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(join(home, ".pi", "agent", "settings.json"), JSON.stringify(value));
}

describe("parsePiBrainUpdatesBlock", () => {
  test("absent block means the disabled default", () => {
    expect(parsePiBrainUpdatesBlock(undefined)).toEqual({
      ok: true,
      value: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
    });
  });

  test("accepts an enabled block with a threshold", () => {
    expect(parsePiBrainUpdatesBlock({ enabled: true, toolCallThreshold: 5 })).toEqual({
      ok: true,
      value: { enabled: true, toolCallThreshold: 5 },
    });
  });

  test("rejects a non-object block and wrong-typed values", () => {
    expect(parsePiBrainUpdatesBlock("yes").ok).toBe(false);
    expect(parsePiBrainUpdatesBlock({ enabled: "yes" }).ok).toBe(false);
    expect(parsePiBrainUpdatesBlock({ toolCallThreshold: 0 }).ok).toBe(false);
    expect(parsePiBrainUpdatesBlock({ toolCallThreshold: 2.5 }).ok).toBe(false);
  });
});

describe("parsePiPreambleRefreshBlock", () => {
  test("absent block means the disabled default", () => {
    expect(parsePiPreambleRefreshBlock(null)).toEqual({
      ok: true,
      value: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
    });
  });

  test("accepts an enabled block and rejects wrong-typed values", () => {
    expect(parsePiPreambleRefreshBlock({ enabled: true })).toEqual({
      ok: true,
      value: { enabled: true },
    });
    expect(parsePiPreambleRefreshBlock({ enabled: 1 }).ok).toBe(false);
  });
});

describe("loadPiBrainConfigs", () => {
  test("missing settings file means both defaults", async () => {
    const configs = await loadPiBrainConfigs(home);
    expect(configs).toEqual({
      brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
      preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
    });
  });

  test("reads both blocks from the vcc-brain object", async () => {
    await writeSettings({
      "vcc-brain": {
        brainUpdates: { enabled: true, toolCallThreshold: 3 },
        preambleRefresh: { enabled: true },
      },
    });
    const configs = await loadPiBrainConfigs(home);
    expect(configs).toEqual({
      brainUpdates: { enabled: true, toolCallThreshold: 3 },
      preambleRefresh: { enabled: true },
    });
  });

  test("fails loud on invalid JSON and wrong-typed blocks", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(join(home, ".pi", "agent", "settings.json"), "{nope");
    await expect(loadPiBrainConfigs(home)).rejects.toThrow("not valid JSON");
    await writeSettings({ "vcc-brain": { brainUpdates: { enabled: "yes" } } });
    await expect(loadPiBrainConfigs(home)).rejects.toThrow("brainUpdates.enabled");
  });
});
