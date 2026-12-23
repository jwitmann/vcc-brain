import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  DEFAULT_PI_BRAIN_UPDATES_CONFIG,
  DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
  loadPiBrainConfigs,
  parsePiAgentsBlock,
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

async function writeProjectConfig(value: unknown) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, ".vcc-brain"), { recursive: true });
  await writeFile(
    join(home, ".vcc-brain", "config.json"),
    typeof value === "string" ? value : JSON.stringify(value),
  );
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
  test("missing project config file means all defaults", async () => {
    const configs = await loadPiBrainConfigs(home, undefined);
    expect(configs).toEqual({
      brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
      preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
      redact: DEFAULT_REDACT_POLICY,
      agents: new Map(),
    });
  });

  test("reads flat top-level blocks from <project>/.vcc-brain/config.json and ignores peers/vcc-brain keys", async () => {
    await writeProjectConfig({
      contextManagement: { enabled: true },
      brainUpdates: { enabled: true, toolCallThreshold: 3 },
      preambleRefresh: { enabled: true },
      redact: { enabled: false },
      agents: { reviewer: { maintenance: false } },
      peers: ["/some/peer/project"],
      "vcc-brain": { redact: { enabled: true, preset: "strict" } },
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

  test("fails loud on invalid JSON and wrong-typed blocks with exact flat error labels", async () => {
    await writeProjectConfig("{nope");
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow("not valid JSON");
    await writeProjectConfig({ brainUpdates: { enabled: "yes" } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow(
      'VCC Brain: The "brainUpdates.enabled" option must be a boolean.',
    );
    await writeProjectConfig({ brainUpdates: { toolCallThreshold: 0 } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow(
      'VCC Brain: The "brainUpdates.toolCallThreshold" option must be a positive integer.',
    );
    await writeProjectConfig({ preambleRefresh: { enabled: "yes" } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow(
      'VCC Brain: The "preambleRefresh.enabled" option must be a boolean.',
    );
    await writeProjectConfig({ redact: { preset: "nope" } });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow('The "redact.preset"');
  });

  test("prefers .vcc-brain/config.json over legacy .operator/config.json and falls back to legacy", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".operator"), { recursive: true });
    await writeFile(
      join(home, ".operator", "config.json"),
      JSON.stringify({ brainUpdates: { enabled: true, toolCallThreshold: 4 } }),
    );
    expect((await loadPiBrainConfigs(home, undefined)).brainUpdates.toolCallThreshold).toBe(4);

    await writeProjectConfig({ brainUpdates: { enabled: true, toolCallThreshold: 9 } });
    expect((await loadPiBrainConfigs(home, undefined)).brainUpdates.toolCallThreshold).toBe(9);

    const { rm } = await import("node:fs/promises");
    await rm(join(home, ".vcc-brain", "config.json"));
    expect((await loadPiBrainConfigs(home, undefined)).brainUpdates.toolCallThreshold).toBe(4);
  });
});

describe("project-config file errors and non-settings sources (R5)", () => {
  test("unreadable project config file throws fail-loud instead of defaulting", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".vcc-brain", "config.json"), { recursive: true });
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow(
      "cannot read project config file",
    );
  });

  test("non-object JSON root throws fail-loud", async () => {
    await writeProjectConfig([1, 2, 3]);
    await expect(loadPiBrainConfigs(home, undefined)).rejects.toThrow("must contain a JSON object");
  });

  test("never reads settings.json vcc-brain keys or PI_CODING_AGENT_DIR settings", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const agentSettingsDir = join(home, ".pi", "agent");
    await mkdir(agentSettingsDir, { recursive: true });
    const settingsPayload = JSON.stringify({
      "vcc-brain": {
        brainUpdates: { enabled: true, toolCallThreshold: 99 },
        redact: { enabled: false },
      },
    });
    await writeFile(join(agentSettingsDir, "settings.json"), settingsPayload);
    expect((await loadPiBrainConfigs(home, undefined)).brainUpdates.enabled).toBe(false);

    const customAgent = join(home, "custom-agent");
    await mkdir(customAgent, { recursive: true });
    await writeFile(join(customAgent, "settings.json"), settingsPayload);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = customAgent;
    try {
      const fromSettingsOnly = await loadPiBrainConfigs(home, undefined);
      expect(fromSettingsOnly.brainUpdates).toEqual(DEFAULT_PI_BRAIN_UPDATES_CONFIG);
      expect(fromSettingsOnly.redact).toEqual(DEFAULT_REDACT_POLICY);

      await writeProjectConfig({ brainUpdates: { enabled: true, toolCallThreshold: 7 } });
      expect((await loadPiBrainConfigs(home, undefined)).brainUpdates).toEqual({
        enabled: true,
        toolCallThreshold: 7,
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

  test("reads the top-level redact block from project config and explicit loader", async () => {
    const { loadPiRedactPolicy } = await import("../src/context-handler.ts");
    await writeProjectConfig({ redact: { preset: "strict" } });
    await expect(loadPiRedactPolicy(home, undefined)).resolves.toEqual({
      ...DEFAULT_REDACT_POLICY,
      preset: "strict",
    });
    await expect(
      loadPiRedactPolicy(home, async () => ({ redact: { preset: "strict" } })),
    ).resolves.toEqual({ ...DEFAULT_REDACT_POLICY, preset: "strict" });
  });

  test("wrong-typed values throw fail-loud with flat redact key label", async () => {
    const { loadPiRedactPolicy } = await import("../src/context-handler.ts");
    await expect(
      loadPiRedactPolicy(home, async () => ({ redact: { enabled: "yes" } })),
    ).rejects.toThrow("redact.enabled");
  });
});

describe("piAgentDir", () => {
  test("defaults to ~/.pi/agent and expands a tilde override", async () => {
    const { piAgentDir } = await import("../src/context-handler.ts");
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      delete process.env.PI_CODING_AGENT_DIR;
      expect(piAgentDir(home)).toBe(join(home, ".pi", "agent"));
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

describe("memoPiProjectConfigBlock (P3)", () => {
  test("one event shares a single underlying read for the project directory", async () => {
    const { memoPiProjectConfigBlock } = await import("../src/context-handler.ts");
    const { loadPiBrainConfigs } = await import("../src/brain-config.ts");
    const { loadPiContextConfig } = await import("../src/context-handler.ts");
    let reads = 0;
    const block = {
      contextManagement: { enabled: false },
      brainUpdates: { enabled: false },
      preambleRefresh: { enabled: false },
    };
    const load = memoPiProjectConfigBlock(home, async (projectDirectory: string) => {
      expect(projectDirectory).toBe(home);
      reads += 1;
      return block;
    });
    await loadPiContextConfig(home, load);
    await loadPiBrainConfigs(home, load);
    await load();
    expect(reads).toBe(1);
  });

  test("a read failure is shared, not retried, within the event", async () => {
    const { memoPiProjectConfigBlock } = await import("../src/context-handler.ts");
    let reads = 0;
    const load = memoPiProjectConfigBlock(home, async () => {
      reads += 1;
      throw new Error("EACCES");
    });
    await expect(load()).rejects.toThrow("EACCES");
    await expect(load()).rejects.toThrow("EACCES");
    expect(reads).toBe(1);
  });

  test("each event gets a fresh memo", async () => {
    const { memoPiProjectConfigBlock } = await import("../src/context-handler.ts");
    let reads = 0;
    const reader = async () => {
      reads += 1;
      return undefined;
    };
    await memoPiProjectConfigBlock(home, reader)();
    await memoPiProjectConfigBlock(home, reader)();
    expect(reads).toBe(2);
  });
});
