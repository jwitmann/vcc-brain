import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  DEFAULT_PI_BRAIN_UPDATES_CONFIG,
  DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
  loadPiBrainConfigs,
  parsePiAgentsBlock,
  parsePiBrainUpdatesBlock,
  parsePiPreambleRefreshBlock,
} from "../src/brain-config.ts";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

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

describe("parsePiAgentsBlock", () => {
  test("absent block means the empty policy map", () => {
    expect(parsePiAgentsBlock(undefined)).toEqual({ ok: true, value: new Map() });
    expect(parsePiAgentsBlock(null)).toEqual({ ok: true, value: new Map() });
  });

  test("parses per-agent overrides with guidance", () => {
    const result = parsePiAgentsBlock({
      reviewer: { memoryContext: false },
      default: { guidance: "Shared note." },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.get("reviewer")).toEqual({
      memoryContext: false,
      maintenance: true,
      guidance: [],
      guidanceFiles: [],
    });
    expect(result.value.get("default")).toEqual({
      memoryContext: true,
      maintenance: true,
      guidance: ["Shared note."],
      guidanceFiles: [],
    });
  });

  test("rejects wrong-typed blocks and entries", () => {
    expect(parsePiAgentsBlock("off").ok).toBe(false);
    expect(parsePiAgentsBlock({ reviewer: { maintenance: 0 } }).ok).toBe(false);
    expect(parsePiAgentsBlock({ reviewer: null }).ok).toBe(false);
  });
});

describe("loadPiBrainConfigs", () => {
  test("missing settings file means all defaults", async () => {
    const configs = await loadPiBrainConfigs(home, undefined);
    expect(configs).toEqual({
      brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
      preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
      redact: DEFAULT_REDACT_POLICY,
      agents: new Map(),
    });
  });

  test("reads all four blocks from the vcc-brain object", async () => {
    await writeSettings({
      "vcc-brain": {
        brainUpdates: { enabled: true, toolCallThreshold: 3 },
        preambleRefresh: { enabled: true },
        redact: { enabled: false },
        agents: { reviewer: { maintenance: false } },
      },
    });
    const configs = await loadPiBrainConfigs(home, undefined);
    expect(configs).toEqual({
      brainUpdates: { enabled: true, toolCallThreshold: 3 },
      preambleRefresh: { enabled: true },
      redact: { ...DEFAULT_REDACT_POLICY, enabled: false },
      agents: new Map([
        ["reviewer", { memoryContext: true, maintenance: false, guidance: [], guidanceFiles: [] }],
      ]),
    });
  });

  test("fails loud on invalid JSON and wrong-typed blocks", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(join(home, ".pi", "agent", "settings.json"), "{nope");
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow("not valid JSON");
    await writeSettings({ "vcc-brain": { brainUpdates: { enabled: "yes" } } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow("brainUpdates.enabled");
    await writeSettings({ "vcc-brain": { redact: { preset: "nope" } } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow("redact.preset");
  });
});

describe("settings-file errors and agent directory (R5/H8)", () => {
  test("unreadable settings file throws fail-loud instead of defaulting", async () => {
    const { mkdir } = await import("node:fs/promises");
    // A directory at the settings path: readFile fails with EISDIR, a
    // real I/O error that must not silently disable features.
    await mkdir(join(home, ".pi", "agent", "settings.json"), { recursive: true });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow(
      "cannot read Pi settings file",
    );
  });

  test("PI_CODING_AGENT_DIR override moves the settings file", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const custom = join(home, "custom-agent");
    await mkdir(custom, { recursive: true });
    await writeFile(
      join(custom, "settings.json"),
      JSON.stringify({ "vcc-brain": { brainUpdates: { enabled: true, toolCallThreshold: 3 } } }),
    );
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = custom;
    try {
      const configs = await loadPiBrainConfigs(home, undefined);
      expect(configs.brainUpdates).toEqual({ enabled: true, toolCallThreshold: 3 });
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });

  test("missing settings file under the override still means defaults", async () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(home, "empty-agent");
    try {
      const configs = await loadPiBrainConfigs(home, undefined);
      expect(configs).toEqual({
        brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
        preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
        redact: DEFAULT_REDACT_POLICY,
        agents: new Map(),
      });
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });
});

describe("loadPiRedactPolicy", () => {
  test("missing block means the default-on policy", async () => {
    const { loadPiRedactPolicy } = await import("../src/context-handler.ts");
    await expect(loadPiRedactPolicy(home, async () => undefined)).resolves.toEqual(
      DEFAULT_REDACT_POLICY,
    );
  });

  test("reads the vcc-brain.redact block", async () => {
    const { loadPiRedactPolicy } = await import("../src/context-handler.ts");
    await expect(
      loadPiRedactPolicy(home, async () => ({ redact: { preset: "strict" } })),
    ).resolves.toEqual({ ...DEFAULT_REDACT_POLICY, preset: "strict" });
  });

  test("wrong-typed values throw fail-loud", async () => {
    const { loadPiRedactPolicy } = await import("../src/context-handler.ts");
    await expect(
      loadPiRedactPolicy(home, async () => ({ redact: { enabled: "yes" } })),
    ).rejects.toThrow("vcc-brain.redact.enabled");
  });
});

describe("piAgentDir", () => {
  test("defaults to ~/.pi/agent and expands a tilde override", async () => {
    const { piAgentDir, piSettingsFile } = await import("../src/context-handler.ts");
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      delete process.env.PI_CODING_AGENT_DIR;
      expect(piAgentDir(home)).toBe(join(home, ".pi", "agent"));
      expect(piSettingsFile(home)).toBe(join(home, ".pi", "agent", "settings.json"));
      process.env.PI_CODING_AGENT_DIR = "~/roaming-agent";
      expect(piAgentDir(home)).toBe(join(home, "roaming-agent"));
      process.env.PI_CODING_AGENT_DIR = "/abs/agent";
      expect(piAgentDir(home)).toBe("/abs/agent");
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });
});

describe("memoPiSettingsBlock (P3)", () => {
  test("one event shares a single underlying read", async () => {
    const { memoPiSettingsBlock } = await import("../src/context-handler.ts");
    const { loadPiBrainConfigs } = await import("../src/brain-config.ts");
    const { loadPiContextConfig } = await import("../src/context-handler.ts");
    let reads = 0;
    const block = {
      contextManagement: { enabled: false },
      brainUpdates: { enabled: false },
      preambleRefresh: { enabled: false },
    };
    const load = memoPiSettingsBlock(home, async () => {
      reads += 1;
      return block;
    });
    await loadPiContextConfig(home, load);
    await loadPiBrainConfigs(home, load);
    await load();
    expect(reads).toBe(1);
  });

  test("a read failure is shared, not retried, within the event", async () => {
    const { memoPiSettingsBlock } = await import("../src/context-handler.ts");
    let reads = 0;
    const load = memoPiSettingsBlock(home, async () => {
      reads += 1;
      throw new Error("EACCES");
    });
    await expect(load()).rejects.toThrow("EACCES");
    await expect(load()).rejects.toThrow("EACCES");
    expect(reads).toBe(1);
  });

  test("each event gets a fresh memo", async () => {
    const { memoPiSettingsBlock } = await import("../src/context-handler.ts");
    let reads = 0;
    const reader = async () => {
      reads += 1;
      return undefined;
    };
    await memoPiSettingsBlock(home, reader)();
    await memoPiSettingsBlock(home, reader)();
    expect(reads).toBe(2);
  });
});
