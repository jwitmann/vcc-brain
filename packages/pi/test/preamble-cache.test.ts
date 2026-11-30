import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const core = vi.hoisted(() => ({
  loadMemorySnapshot: vi.fn(),
  renderPreamble: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@jwitmann/vcc-brain-core/memory/load", () => ({
  loadMemorySnapshot: core.loadMemorySnapshot,
}));
vi.mock("@jwitmann/vcc-brain-core/preamble", () => ({
  renderPreamble: core.renderPreamble,
}));
// Control refresh composition directly: a refresh whose request content
// carries an ephemeral reminder while the cacheable base stays clean.
vi.mock("../src/refresh.ts", () => ({
  maybeRefreshPiPreambleAndRemind: core.refresh,
}));

import operatorPi from "../src/index.ts";

beforeEach(() => {
  core.loadMemorySnapshot.mockReset();
  core.renderPreamble.mockReset();
  core.refresh.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("a refreshed preamble never caches the ephemeral reminder (H7 fail-before)", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-cache-home-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-cache-session-"));
  try {
    vi.stubEnv("HOME", home);
    core.loadMemorySnapshot.mockResolvedValue({});
    core.renderPreamble.mockReturnValue({
      loaded: true,
      initialized: true,
      content: "cached-v1",
    });
    core.refresh.mockImplementation(async (options: { readonly baseContent: string }) => ({
      // First composition: fresh render plus the one-shot reminder on the
      // same request. Later compositions: quiet, over whatever is cached.
      content:
        options.baseContent === "cached-v1"
          ? "fresh-v2\n\n<vcc-brain-brain-update-reminder>once</vcc-brain-brain-update-reminder>"
          : options.baseContent,
      cacheable: options.baseContent === "cached-v1" ? "fresh-v2" : options.baseContent,
      refreshed: options.baseContent === "cached-v1",
    }));
    const handlers = new Map<string, unknown>();
    await operatorPi({
      on: (event: string, handler: unknown) => handlers.set(event, handler),
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
    } as unknown as ExtensionAPI);
    const handler = handlers.get("context") as (
      event: { readonly messages: unknown[] },
      context: unknown,
    ) => Promise<{ readonly messages: Array<{ readonly content: readonly { text: string }[] }> }>;
    const context = {
      cwd: "/project",
      hasUI: false,
      abort: vi.fn(),
      getContextUsage: () => ({ tokens: 50000, contextWindow: 100000 }),
      sessionManager: {
        getSessionId: () => "cache-session",
        getSessionDir: () => sessionDir,
      },
    };
    const first = await handler({ messages: [] }, context);
    // The firing request carries both the fresh render and the reminder.
    expect(first.messages[0]?.content[0]?.text).toContain("fresh-v2");
    expect(first.messages[0]?.content[0]?.text).toContain("brain-update-reminder");
    const second = await handler({ messages: [] }, context);
    // The NEXT event proves what was cached: only the reminder-free base.
    // An implementation caching the composed content fails here.
    expect(second.messages[0]?.content[0]?.text).toBe("fresh-v2");
    const third = await handler({ messages: [] }, context);
    expect(third.messages[0]).toBe(second.messages[0]);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});
