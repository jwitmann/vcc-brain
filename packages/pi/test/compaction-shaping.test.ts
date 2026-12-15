import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

import {
  buildPiCompactionOverride,
  isPiTuckPresent,
  piCompactionCause,
  registerPiCompactionShaping,
} from "../src/compaction-shaping.ts";
import {
  createPiSessionRuntime,
  setPiBrainAvailable,
  type PiSessionRuntime,
} from "../src/session-runtime.ts";

// Override inputs must beat the framing overhead (header + recall guide):
// the tool result carries a realistic bulky log that excerpts down, which
// is exactly when verbatim compilation shrinks.
const bulkyLog = " INFO build src/module/file.ts:123 ok\n".repeat(120);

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
  let runtime: PiSessionRuntime;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-shape-"));
    home = await mkdtemp(join(tmpdir(), "pi-home-"));
    runtime = createPiSessionRuntime();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function extension() {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    registerPiCompactionShaping(
      {
        on: (event: string, handler: (...args: never[]) => unknown) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      runtime,
    );
    return handlers;
  }

  function shapeContext() {
    return {
      hasUI: false,
      getContextUsage: () => ({ tokens: 12000, contextWindow: 100000, percent: 12 }),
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
    setPiBrainAvailable(runtime, "shape-session", true);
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

  test("stays silent without an initialized Brain, even when enabled", async () => {
    await enable();
    const handlers = extension();
    const handler = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await handler(compactEvent(), shapeContext());
    const receipt = await readFile(join(dir, "vcc-brain", "receipts", "shape-session.log"), "utf8");
    expect(receipt).toContain('"kind":"refusal"');
    expect(receipt).toContain('"reason":"brain-unavailable"');
    expect(receipt).not.toContain('"engine"');
  });
});

describe("buildPiCompactionOverride", () => {
  function preparation() {
    return {
      firstKeptEntryId: "entry-9",
      tokensBefore: 10_000,
      messagesToSummarize: [
        { role: "user", content: "summarize the build output", timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: bulkyLog }],
          isError: false,
          timestamp: 2,
        },
      ],
      turnPrefixMessages: [],
      isSplitTurn: false,
      previousSummary: undefined,
    };
  }

  test("returns a verbatim override echoing the host cut", () => {
    const override = buildPiCompactionOverride(preparation(), null);
    if (override === undefined) throw new Error("expected an override");
    expect(override.firstKeptEntryId).toBe("entry-9");
    expect(override.tokensBefore).toBe(10_000);
    expect(override.summary).toContain("[vcc-compaction");
  });

  test("honors the passed redaction policy for the compiled checkpoint", () => {
    // The override summary replaces history in the model's view, so the
    // adapter must hand the compiler the policy it renders everything else
    // under. Both directions are asserted: masking under the default policy,
    // and verbatim under an explicit off-switch -- which only holds if the
    // parameter actually reaches the compiler instead of being ignored.
    const secret = `ghp_${"b".repeat(36)}`;
    const base = preparation();
    const prep = {
      ...base,
      messagesToSummarize: [
        { role: "user", content: `deploy with token ${secret}`, timestamp: 1 },
        ...base.messagesToSummarize.slice(1),
      ],
    };
    const masked = buildPiCompactionOverride(prep, DEFAULT_REDACT_POLICY);
    if (masked === undefined) throw new Error("expected an override");
    expect(masked.summary).toContain("deploy with token");
    expect(masked.summary).not.toContain(secret);

    const verbatim = buildPiCompactionOverride(prep, {
      ...DEFAULT_REDACT_POLICY,
      enabled: false,
    });
    if (verbatim === undefined) throw new Error("expected an override");
    expect(verbatim.summary).toContain(secret);
  });

  test("includes the turn prefix in the summarized scope", () => {
    const override = buildPiCompactionOverride(
      {
        ...preparation(),
        isSplitTurn: true,
        turnPrefixMessages: [{ role: "user", content: "keep going", timestamp: 3 }],
      },
      null,
    );
    if (override === undefined) throw new Error("expected an override");
    expect(override.summary).toContain("3 messages");
  });

  test("abstains on a tiny range even when the kept tail is large (H6)", () => {
    // tokensBefore counts the whole context including the kept tail; the
    // shrink budget is the discarded range only, so a large tail cannot
    // smuggle a growing checkpoint through.
    const tiny = {
      ...preparation(),
      tokensBefore: 10_000,
      messagesToSummarize: [
        { role: "user", content: "do the thing", timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: "done" }],
          isError: false,
          timestamp: 2,
        },
      ],
    };
    expect(buildPiCompactionOverride(tiny, null)).toBeUndefined();
  });

  test("rejects negative and non-finite token counts", () => {
    expect(buildPiCompactionOverride({ ...preparation(), tokensBefore: -5 }, null)).toBeUndefined();
    expect(
      buildPiCompactionOverride({ ...preparation(), tokensBefore: Number.NaN }, null),
    ).toBeUndefined();
  });

  test("ignores the turn prefix unless the turn is split", () => {
    const prefixed = {
      ...preparation(),
      turnPrefixMessages: [{ role: "user", content: "keep going", timestamp: 3 }],
    };
    const unsplit = buildPiCompactionOverride({ ...prefixed, isSplitTurn: false }, null);
    if (unsplit === undefined) throw new Error("expected an override");
    expect(unsplit.summary).toContain("2 messages");
  });
});

describe("verbatim override receipts", () => {
  let dir = "";
  let home = "";
  let runtime: PiSessionRuntime;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-verbatim-"));
    home = await mkdtemp(join(tmpdir(), "pi-verbatim-home-"));
    runtime = createPiSessionRuntime();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function extension() {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    registerPiCompactionShaping(
      {
        on: (event: string, handler: (...args: never[]) => unknown) => handlers.set(event, handler),
      } as unknown as ExtensionAPI,
      runtime,
    );
    return handlers;
  }

  function withBrain(): void {
    setPiBrainAvailable(runtime, "verbatim-session", true);
  }

  function shapeContext() {
    return {
      hasUI: false,
      getContextUsage: () => ({ tokens: 10000, contextWindow: 100000, percent: 10 }),
      sessionManager: {
        getSessionId: () => "verbatim-session",
        getSessionDir: () => dir,
      },
      ui: { setStatus: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, t: string) => t } },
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

  function beforeEvent() {
    return {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "entry-9",
        tokensBefore: 10_000,
        messagesToSummarize: [
          { role: "user", content: "summarize the build output", timestamp: 1 },
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "read",
            content: [{ type: "text", text: bulkyLog }],
            isError: false,
            timestamp: 2,
          },
        ],
        turnPrefixMessages: [],
        isSplitTurn: false,
        previousSummary: undefined,
      },
      branchEntries: [],
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    };
  }

  test("override then compact records a vcc-engine receipt", async () => {
    await enable();
    withBrain();
    const handlers = extension();
    const before = handlers.get("session_before_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const result = (await before(beforeEvent(), shapeContext())) as {
      readonly compaction?: { readonly summary: string };
    };
    expect(result?.compaction?.summary).toContain("[vcc-compaction");
    const after = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await after(
      {
        type: "session_compact",
        compactionEntry: {
          summary: result?.compaction?.summary ?? "",
          tokensBefore: 10_000,
        },
        fromExtension: true,
        reason: "threshold",
        willRetry: false,
      },
      shapeContext(),
    );
    const receipt = await readFile(
      join(dir, "vcc-brain", "receipts", "verbatim-session.log"),
      "utf8",
    );
    expect(receipt).toContain('"engine":"vcc"');
  });

  test("abstain then compact records an unknown-engine receipt", async () => {
    await enable();
    withBrain();
    const handlers = extension();
    const before = handlers.get("session_before_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const tiny = {
      ...beforeEvent(),
      preparation: {
        ...beforeEvent().preparation,
        tokensBefore: 1,
        // A range the framing overhead cannot beat: the guard abstains no
        // matter what tokensBefore claims.
        messagesToSummarize: [
          { role: "user", content: "do the thing", timestamp: 1 },
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "read",
            content: [{ type: "text", text: "done" }],
            isError: false,
            timestamp: 2,
          },
        ],
      },
    };
    expect(await before(tiny, shapeContext())).toBe(undefined);
    const after = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await after(
      {
        type: "session_compact",
        compactionEntry: { summary: "host summary", tokensBefore: 1 },
        fromExtension: false,
        reason: "threshold",
        willRetry: false,
      },
      shapeContext(),
    );
    const receipt = await readFile(
      join(dir, "vcc-brain", "receipts", "verbatim-session.log"),
      "utf8",
    );
    expect(receipt).toContain('"engine":"unknown"');
  });

  test("firing override persists the seq-to-entry mapping", async () => {
    await enable();
    withBrain();
    const userMsg = { role: "user", content: "summarize the build output", timestamp: 1 };
    const toolMsg = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: bulkyLog }],
      isError: false,
      timestamp: 2,
    };
    const keptMsg = { role: "user", content: "kept tail", timestamp: 3 };
    // Raw branch entries, exactly as the host summarized them: mapping
    // needs no session-manager projection call on any host shape.
    const branchEntries = [
      { type: "message", id: "e1", timestamp: 1, message: userMsg },
      { type: "message", id: "e2", timestamp: 2, message: toolMsg },
      { type: "message", id: "entry-9", timestamp: 3, message: keptMsg },
    ];
    const handlers = extension();
    const before = handlers.get("session_before_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const result = (await before(
      {
        type: "session_before_compact",
        preparation: {
          firstKeptEntryId: "entry-9",
          tokensBefore: 10_000,
          messagesToSummarize: [userMsg, toolMsg],
          turnPrefixMessages: [],
          isSplitTurn: false,
          previousSummary: undefined,
        },
        branchEntries,
        reason: "threshold",
        willRetry: false,
        signal: new AbortController().signal,
      },
      shapeContext(),
    )) as { readonly compaction?: { readonly summary: string } };
    expect(result?.compaction?.summary).toContain("[vcc-compaction");
    const stored = JSON.parse(
      await readFile(join(dir, "vcc-brain", "checkpoint-maps", "verbatim-session.json"), "utf8"),
    );
    expect(stored.mappings).toHaveLength(1);
    expect(stored.mappings[0].entries).toEqual([
      { seq: 1, entryId: "e1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      { seq: 2, entryId: "e2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
    ]);
  });

  test("a stale mode key is ignored: the override still fires", async () => {
    await enable();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true, mode: "vcc" } } }),
    );
    withBrain();
    const userMsg = { role: "user", content: "summarize the build output", timestamp: 1 };
    const toolMsg = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: bulkyLog }],
      isError: false,
      timestamp: 2,
    };
    const keptMsg = { role: "user", content: "kept tail", timestamp: 3 };
    const handlers = extension();
    const before = handlers.get("session_before_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const result = (await before(
      {
        type: "session_before_compact",
        preparation: {
          firstKeptEntryId: "entry-9",
          tokensBefore: 10_000,
          messagesToSummarize: [userMsg, toolMsg],
          turnPrefixMessages: [],
          isSplitTurn: false,
          previousSummary: undefined,
        },
        branchEntries: [
          { type: "message", id: "e1", timestamp: 1, message: userMsg },
          { type: "message", id: "e2", timestamp: 2, message: toolMsg },
          { type: "message", id: "entry-9", timestamp: 3, message: keptMsg },
        ],
        reason: "threshold",
        willRetry: false,
        signal: new AbortController().signal,
      },
      shapeContext(),
    )) as {
      readonly compaction?: { readonly summary?: unknown };
    };
    expect(result?.compaction?.summary).toContain("[vcc-compaction");
    expect(existsSync(join(dir, "vcc-brain", "checkpoint-maps", "verbatim-session.json"))).toBe(
      true,
    );
  });

  test("host failure records backoff; success clears it", async () => {
    await enable();
    withBrain();
    const handlers = extension();
    const failed = handlers.get("session_compact_failed") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await failed({ type: "session_compact_failed", reason: "threshold" }, shapeContext());
    expect(runtime.lastCompactionFailure.has("verbatim-session")).toBe(true);
    const after = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await after(
      {
        type: "session_compact",
        compactionEntry: { summary: "host summary", tokensBefore: 10000 },
        fromExtension: false,
        reason: "threshold",
        willRetry: false,
      },
      shapeContext(),
    );
    expect(runtime.lastCompactionFailure.has("verbatim-session")).toBe(false);
    const receipt = await readFile(
      join(dir, "vcc-brain", "receipts", "verbatim-session.log"),
      "utf8",
    );
    expect(receipt).toContain('"engine":"unknown"');
  });

  test("failed compaction drops the pending override", async () => {
    await enable();
    withBrain();
    const handlers = extension();
    const before = handlers.get("session_before_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    const result = (await before(beforeEvent(), shapeContext())) as {
      readonly compaction?: { readonly summary: string };
    };
    expect(result?.compaction?.summary).toContain("[vcc-compaction");
    const failed = handlers.get("session_compact_failed") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await failed({ type: "session_compact_failed", reason: "threshold" }, shapeContext());
    // A later host compact must not inherit the dropped override.
    const after = handlers.get("session_compact") as (
      event: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await after(
      {
        type: "session_compact",
        compactionEntry: { summary: result?.compaction?.summary ?? "", tokensBefore: 10_000 },
        fromExtension: true,
        reason: "threshold",
        willRetry: false,
      },
      shapeContext(),
    );
    const receipt = await readFile(
      join(dir, "vcc-brain", "receipts", "verbatim-session.log"),
      "utf8",
    );
    expect(receipt).toContain('"engine":"unknown"');
  });
});

describe("pi-tuck deferral", () => {
  let home = "";
  let runtime: PiSessionRuntime;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "pi-tuck-home-"));
    runtime = createPiSessionRuntime();
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function handlers() {
    const seen = new Map<string, (...args: never[]) => unknown>();
    registerPiCompactionShaping(
      {
        on: (event: string, handler: (...args: never[]) => unknown) => seen.set(event, handler),
      } as unknown as ExtensionAPI,
      runtime,
    );
    return seen;
  }

  function withBrain(): void {
    setPiBrainAvailable(runtime, "tuck-session", true);
  }

  function shapeContext(dir: string) {
    return {
      hasUI: false,
      getContextUsage: () => ({ tokens: 10000, contextWindow: 100000, percent: 10 }),
      sessionManager: {
        getSessionId: () => "tuck-session",
        getSessionDir: () => dir,
      },
      ui: { setStatus: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, t: string) => t } },
    };
  }

  function beforeEvent() {
    return {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "entry-9",
        tokensBefore: 10_000,
        messagesToSummarize: [
          { role: "user", content: "summarize the build output", timestamp: 1 },
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "read",
            content: [{ type: "text", text: bulkyLog }],
            isError: false,
            timestamp: 2,
          },
        ],
        turnPrefixMessages: [],
        isSplitTurn: false,
        previousSummary: undefined,
      },
      branchEntries: [],
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    };
  }

  test("isPiTuckPresent follows the agent-dir marker file", async () => {
    vi.stubEnv("HOME", home);
    expect(isPiTuckPresent(undefined)).toBe(false);
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(join(home, ".pi", "agent", "pi-tuck.json"), "{}");
    expect(isPiTuckPresent(undefined)).toBe(true);
  });

  test("override stays holstered when pi-tuck is installed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tuck-dir-"));
    try {
      const { writeFile, mkdir } = await import("node:fs/promises");
      await mkdir(join(home, ".pi", "agent"), { recursive: true });
      await writeFile(join(home, ".pi", "agent", "settings.json"), "{}");
      await writeFile(join(home, ".pi", "agent", "pi-tuck.json"), "{}");
      vi.stubEnv("HOME", home);
      // contextManagement must be enabled so the deferral (not the gate)
      // is what abstains: rewrite settings with the block enabled.
      await writeFile(
        join(home, ".pi", "agent", "settings.json"),
        JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true } } }),
      );
      const seen = handlers();
      const before = seen.get("session_before_compact") as (
        event: unknown,
        context: unknown,
      ) => Promise<unknown>;
      expect(await before(beforeEvent(), shapeContext(dir))).toBe(undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("clobbered override is not mislabeled vcc", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-clobber-"));
    try {
      const { writeFile, mkdir } = await import("node:fs/promises");
      await mkdir(join(home, ".pi", "agent"), { recursive: true });
      await writeFile(
        join(home, ".pi", "agent", "settings.json"),
        JSON.stringify({ "vcc-brain": { contextManagement: { enabled: true } } }),
      );
      vi.stubEnv("HOME", home);
      withBrain();
      const seen = handlers();
      const before = seen.get("session_before_compact") as (
        event: unknown,
        context: unknown,
      ) => Promise<unknown>;
      const result = (await before(beforeEvent(), shapeContext(dir))) as {
        readonly compaction?: { readonly summary: string };
      };
      expect(result?.compaction?.summary).toContain("[vcc-compaction");
      // A later handler won the last-wins merge: the persisted summary is
      // not ours, so the receipt must not claim the vcc engine.
      const after = seen.get("session_compact") as (
        event: unknown,
        context: unknown,
      ) => Promise<unknown>;
      await after(
        {
          type: "session_compact",
          compactionEntry: { summary: "someone else won", tokensBefore: 10_000 },
          fromExtension: true,
          reason: "threshold",
          willRetry: false,
        },
        shapeContext(dir),
      );
      const receipt = await readFile(
        join(dir, "vcc-brain", "receipts", "tuck-session.log"),
        "utf8",
      );
      expect(receipt).toContain('"engine":"unknown"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("pi-tuck detection follows an overridden agent directory (H8)", async () => {
  const { isPiTuckPresent } = await import("../src/compaction-shaping.ts");
  const { writeFile, mkdir } = await import("node:fs/promises");
  const localHome = await mkdtemp(join(tmpdir(), "pi-tuck-override-"));
  try {
    const custom = join(localHome, "custom-agent");
    await mkdir(custom, { recursive: true });
    await writeFile(join(custom, "pi-tuck.json"), "{}");
    // Default location has no marker; only the override does.
    vi.stubEnv("HOME", localHome);
    vi.stubEnv("PI_CODING_AGENT_DIR", custom);
    expect(isPiTuckPresent(undefined)).toBe(true);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(localHome, "empty-agent"));
    expect(isPiTuckPresent(undefined)).toBe(false);
  } finally {
    await rm(localHome, { recursive: true, force: true });
  }
});
