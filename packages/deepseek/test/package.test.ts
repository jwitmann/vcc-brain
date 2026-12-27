import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

import { beforeEach, describe, expect, test, vi } from "vitest";

const core = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: core.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: core.renderPreamble,
}));

import { apply, inject, name } from "../src/index.ts";

const packageDirectory = resolve(import.meta.dirname, "..");

beforeEach(() => {
  core.loadMemorySnapshot.mockReset();
  core.renderPreamble.mockReset();
});

describe("DeepSeek adapter package", () => {
  test("exports a function Host plugin", () => {
    expect(name).toBe("vcc-brain");
    expect(inject).toEqual(["systemPrompt"]);
    expect(apply).toBeTypeOf("function");
  });

  test("mounts the Host plugin through its bundle patch", async () => {
    const patch = await readFile(resolve(packageDirectory, "cordis.patch.yml"), "utf8");

    expect(patch).toContain("id: vcc-brain");
    expect(patch).toContain("@jwitmann/vcc-brain-deepseek");
    expect(patch).toContain("id: vcc-brain-tool-recall");
    expect(patch).toContain("@jwitmann/vcc-brain-deepseek/tool");
    expect(parseBundleRows(patch).map(row => row.id)).toEqual([
      "vcc-brain",
      "vcc-brain-tool-recall",
    ]);
  });

  test("keeps both recall tool rows when VCC compaction also inserts tool-recall", async () => {
    const patch = await readFile(resolve(packageDirectory, "cordis.patch.yml"), "utf8");
    const brainRows = parseBundleRows(patch);
    expect(new Set(brainRows.map(row => row.id)).size).toBe(brainRows.length);

    const vccBundleRow = { id: "tool-recall", name: "dsh-compaction-vcc/tool" };
    const profileRow = {
      id: "tool-recall",
      name: "file:///profile/node_modules/@deepseek-ai/dsh-compaction-basic/src/tool.js",
    };
    const layerOrders = [
      [...brainRows, vccBundleRow],
      [vccBundleRow, ...brainRows],
      [...brainRows, vccBundleRow, profileRow],
    ];

    for (const rows of layerOrders) {
      // Mirrors Cordis Group.update keying entries by options.id.
      const byId = Object.fromEntries(rows.map(row => [row.id, row] as const));
      expect(byId["vcc-brain-tool-recall"]?.name).toBe("@jwitmann/vcc-brain-deepseek/tool");
      expect(byId["vcc-brain"]?.name).toBe("@jwitmann/vcc-brain-deepseek");
      expect(Object.values(byId).some(row => row.id === "tool-recall")).toBe(true);
    }
  });

  test("declares engines.dsh and DSH peers covering 0.3.0-rc.2 through 0.4.x", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(packageDirectory, "package.json"), "utf8"),
    ) as {
      engines: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    const supportedRange = ">=0.3.0-rc.2 <0.5.0-0";
    expect(manifest.engines.dsh).toBe(supportedRange);
    for (const [peer, range] of Object.entries(manifest.peerDependencies)) {
      if (peer === "@deepseek-ai/dsh" || peer.startsWith("@deepseek-ai/dsh-")) {
        expect(range).toBe(supportedRange);
      }
    }
    expect(manifest.peerDependencies["@deepseek-ai/cordis"]).toBe("^4.2.0");
  });

  test("contributes a static VCC Brain indicator beside the composer readings", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(packageDirectory, "package.json"), "utf8"),
    ) as {
      version: string;
      exports: Record<string, string>;
      dsh: { client: { platform: string; inject: string[] } };
    };
    expect(manifest.exports["./client"]).toBe("./dist/client.js");
    expect(manifest.exports["./tool"]).toBe("./dist/tool.js");
    expect(manifest.dsh.client).toEqual({
      platform: "web",
      inject: ["@deepseek-ai/dsh-client-ui-conversation"],
    });

    type Element = {
      type: string;
      props: Record<string, unknown>;
      children: Array<Element | string>;
    };
    type ClientPlugin = {
      inject: string[];
      apply: (context: {
        effect: (register: () => () => void, label: string) => void;
        slots: {
          inject: (name: string, register: () => unknown) => void;
          register: (options: Record<string, unknown>, component: () => Element) => unknown;
        };
      }) => void;
    };
    let plugin: ClientPlugin | undefined;
    const css = await readFile(resolve(packageDirectory, "src/client.css"), "utf8");
    const source = (await readFile(resolve(packageDirectory, "src/client.js"), "utf8"))
      .replace("__VCC_BRAIN_VERSION__", manifest.version)
      .replace('"__VCC_BRAIN_CSS__"', JSON.stringify(css));
    const style = { textContent: "", remove: vi.fn() };
    const appendChild = vi.fn();
    runInNewContext(source, {
      document: { createElement: vi.fn(() => style), head: { appendChild } },
      window: {
        __ModuleLoader__: {
          load: ({
            id,
            factory,
          }: {
            id: string;
            factory: (require: (id: string) => unknown) => ClientPlugin;
          }) => {
            expect(id).toBe("@jwitmann/vcc-brain-deepseek");
            plugin = factory(id => {
              expect(id).toBe("react");
              return {
                createElement: (
                  type: string,
                  props: Record<string, unknown>,
                  ...children: Array<Element | string>
                ) => ({ type, props, children }),
              };
            });
          },
        },
      },
    });

    const register = vi.fn();
    const injectSlot = vi.fn((_name: string, callback: () => unknown) => callback());
    const effect = vi.fn((callback: () => () => void) => callback());
    expect(plugin?.inject).toEqual(["slots"]);
    plugin?.apply({ effect, slots: { inject: injectSlot, register } });
    expect(effect).toHaveBeenCalledWith(expect.any(Function), "vcc-brain: indicator style");
    expect(style.textContent).toBe(css);
    expect(appendChild).toHaveBeenCalledWith(style);
    expect(css).toContain("border: none");
    expect(css).toContain(".vcc-brain-indicator:hover");
    expect(css).toContain("background: var(--dsw-alias-interactive-bg-hover)");
    expect(css).toContain("color: var(--dsw-alias-label-secondary)");
    expect(css).toContain("user-select: none");
    expect(injectSlot).toHaveBeenCalledWith("conversation.composer.dock", expect.any(Function));
    expect(register).toHaveBeenCalledWith(
      { name: "conversation.composer.dock", id: "vcc-brain", order: -1 },
      expect.any(Function),
    );
    const indicator = (register.mock.calls[0][1] as () => Element)();
    expect(indicator.type).toBe("span");
    expect(indicator.props.className).toBe("vcc-brain-indicator");
    expect(indicator.children).toEqual([
      {
        type: "span",
        props: { className: "vcc-brain-indicator__label" },
        children: [`VCC Brain Ready (v${manifest.version})`],
      },
    ]);
    (effect.mock.results[0].value as () => void)();
    expect(style.remove).toHaveBeenCalledOnce();
  });

  test("coalesces concurrent rendering and keeps one stable preamble per live agent", async () => {
    const deferred = Promise.withResolvers<object>();
    core.loadMemorySnapshot.mockReturnValue(deferred.promise);
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const agent = createAgent("/project");
    const runtime = createRuntime();

    apply(runtime.context);
    const firstPending = runtime.assemble(agent);
    const secondPending = runtime.assemble(agent);

    expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();
    expect(core.loadMemorySnapshot).toHaveBeenCalledWith("/project", expect.any(String), true);
    deferred.resolve({});
    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first.sections[0]).toEqual({
      name: "vcc-brain:memory",
      order: -1100,
      text: "operator preamble",
      interpolate: false,
    });
    expect(second.sections[0]).toEqual(first.sections[0]);
    expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();
  });

  test("renders independently for distinct conversation agents", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble
      .mockReturnValueOnce({ loaded: true, content: "parent preamble" })
      .mockReturnValueOnce({ loaded: true, content: "child preamble" });
    const runtime = createRuntime();
    apply(runtime.context);

    const parent = await runtime.assemble(createAgent("/parent"));
    const child = await runtime.assemble(createAgent("/child"));

    expect(parent.sections[0]?.text).toBe("parent preamble");
    expect(child.sections[0]?.text).toBe("child preamble");
    expect(core.loadMemorySnapshot.mock.calls.map(call => call[0])).toEqual(["/parent", "/child"]);
  });

  test("does not render for diagnostic assemblies without an agent", async () => {
    const runtime = createRuntime();
    apply(runtime.context);

    const assembly = await runtime.assemble(undefined);

    expect(assembly.sections).toEqual([]);
    expect(core.loadMemorySnapshot).not.toHaveBeenCalled();
  });

  test("injects the canonical diagnostic returned by Core", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: false, content: "canonical diagnostic" });
    const runtime = createRuntime();
    apply(runtime.context);

    const assembly = await runtime.assemble(createAgent("/project"));

    expect(assembly.sections[0]?.text).toBe("canonical diagnostic");
  });

  test("skips the section after an unexpected render failure without poisoning later renders", async () => {
    const failure = new Error("read failed");
    core.loadMemorySnapshot.mockRejectedValueOnce(failure);
    const agent = createAgent("/project");
    const runtime = createRuntime();
    apply(runtime.context);

    // One transient failure skips the section instead of rejecting into the
    // host, and the rejection is never cached.
    const skipped = await runtime.assemble(agent);
    expect(skipped.sections).toEqual([]);

    // A later render for the same agent recovers.
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "recovered" });
    const recovered = await runtime.assemble(agent);
    expect(recovered.sections[0]).toEqual({
      name: "vcc-brain:memory",
      order: -1100,
      text: "recovered",
      interpolate: false,
    });
    expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
  });

  test("skips the section for a subagent that opts out of memory context", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const runtime = createRuntime();
    apply(runtime.context, { agents: { subagent: { memoryContext: false } } });

    const skipped = await runtime.assemble(createSubAgent("/project"));
    expect(skipped.sections).toEqual([]);

    const main = await runtime.assemble(createAgent("/project"));
    expect(main.sections[0]?.text).toBe("operator preamble");
  });

  test("injects only guidance for an opted-out subagent with its own brief", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const runtime = createRuntime();
    apply(runtime.context, {
      agents: { subagent: { memoryContext: false, guidance: "Scout brief." } },
    });

    const assembly = await runtime.assemble(createSubAgent("/project"));

    expect(assembly.sections).toEqual([
      {
        name: "vcc-brain:memory",
        order: -1100,
        text: "<vcc-brain-agent-guidance>\nScout brief.\n</vcc-brain-agent-guidance>",
        interpolate: false,
      },
    ]);
  });

  test("scrubs secrets in agent guidance before injection", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const runtime = createRuntime();
    apply(runtime.context, {
      agents: {
        subagent: { memoryContext: false, guidance: 'key AWS_KEY="AKIAIOSFODNN7EXAMPLE"' },
      },
    });

    const assembly = await runtime.assemble(createSubAgent("/project"));
    const text = assembly.sections[0]?.text as string;
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).toContain("<vcc-brain-agent-guidance>");
  });

  test("applies the default entry to agents without one", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const runtime = createRuntime();
    apply(runtime.context, { agents: { default: { guidance: "Shared note." } } });

    const assembly = await runtime.assemble(createAgent("/project"));

    expect(assembly.sections[0]?.text).toBe(
      "operator preamble\n\n<vcc-brain-agent-guidance>\nShared note.\n</vcc-brain-agent-guidance>",
    );
  });

  test("skips the section when an opted-out agent's guidance cannot be resolved", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const runtime = createRuntime();
    apply(runtime.context, {
      agents: { subagent: { memoryContext: false, guidanceFiles: ["missing.md"] } },
    });

    const assembly = await runtime.assemble(createSubAgent("/project"));

    expect(assembly.sections).toEqual([]);
  });

  test("re-renders the cached preamble when the project redact policy flips", async () => {
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({ loaded: true, content: "operator preamble" });
    const project = await mkdtemp(join(tmpdir(), "vcc-brain-dsh-redact-"));
    try {
      const runtime = createRuntime();
      apply(runtime.context);
      const agent = createAgent(project);
      await runtime.assemble(agent);
      await runtime.assemble(agent);
      expect(core.loadMemorySnapshot).toHaveBeenCalledOnce();

      // A mid-session policy flip must not keep serving the render
      // scrubbed under the old policy.
      await mkdir(join(project, ".vcc-brain"), { recursive: true });
      await writeFile(
        join(project, ".vcc-brain", "config.json"),
        JSON.stringify({ redact: { preset: "strict" } }),
      );
      await runtime.assemble(agent);
      expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);

      await runtime.assemble(agent);
      expect(core.loadMemorySnapshot).toHaveBeenCalledTimes(2);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});

type TestAgent = {
  readonly session: {
    readonly header: { readonly cwd: string; readonly parentSession?: string };
    readonly meta?: { readonly agentPreset?: string; readonly origin?: string };
  };
  readonly parentAgent?: unknown;
};

function createSubAgent(cwd: string): TestAgent {
  return { session: { header: { cwd, parentSession: "/parent.jsonl" } } };
}

type TestAssembly = {
  readonly sections: Array<{
    readonly name: string;
    readonly order: number;
    readonly text: string;
    readonly interpolate?: boolean;
  }>;
  readonly contexts: unknown[];
  readonly tools: unknown[];
  readonly variables: Record<string, string | undefined>;
};

function createAgent(cwd: string): TestAgent {
  return { session: { header: { cwd } } };
}

function parseBundleRows(patch: string): Array<{ readonly id: string; readonly name: string }> {
  const rows: Array<{ id: string; name: string }> = [];
  const lines = patch.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const idMatch = /^ {4}- id: (.+)$/.exec(lines[index] ?? "");
    if (idMatch === null) continue;
    const nameLine = (lines[index + 1] ?? "").trim();
    if (!nameLine.startsWith("name:")) continue;
    rows.push({
      id: (idMatch[1] ?? "").replace(/^['"]|['"]$/g, ""),
      name: nameLine
        .slice("name:".length)
        .trim()
        .replace(/^['"]|['"]$/g, ""),
    });
  }
  return rows;
}

function createRuntime(): {
  readonly context: Parameters<typeof apply>[0];
  readonly assemble: (agent: TestAgent | undefined) => Promise<TestAssembly>;
} {
  let assemble:
    | ((
        assembly: TestAssembly,
        context: { agent?: TestAgent },
        next: () => Promise<TestAssembly>,
      ) => Promise<TestAssembly>)
    | undefined;
  const context = {
    inject: vi.fn(),
    on: (event: string, handler: typeof assemble) => {
      if (event === "system-prompt/assemble") assemble = handler;
    },
  } as unknown as Parameters<typeof apply>[0];

  return {
    context,
    async assemble(agent) {
      if (assemble === undefined) throw new Error("system-prompt/assemble was not registered");
      const assembly: TestAssembly = {
        sections: [],
        contexts: [],
        tools: [],
        variables: {},
      };
      const assembleContext = agent === undefined ? {} : { agent };
      return assemble(assembly, assembleContext, () => Promise.resolve(assembly));
    },
  };
}
