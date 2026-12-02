import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";

import { runHelperBinary } from "@jwitmann/vcc-brain-core/helper-binary";
import { registerPiCrossSessionRecall } from "../src/search-sessions.ts";

type ToolDef = {
  readonly name: string;
  readonly execute: (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ readonly content: readonly { readonly text?: string }[] }>;
};

function captureTools(): Map<string, ToolDef> {
  const tools = new Map<string, ToolDef>();
  registerPiCrossSessionRecall({
    registerTool: (tool: ToolDef) => tools.set(tool.name, tool),
  } as unknown as ExtensionAPI);
  return tools;
}

function ctx() {
  return { cwd: "/proj" };
}

describe("vcc-brain-search-sessions validation", () => {
  test("rejects missing keywords and dash-prefixed words", async () => {
    const tools = captureTools();
    const search = tools.get("vcc-brain-search-sessions");
    expect(search).toBeDefined();
    if (search === undefined) return;
    const missing = await search.execute("t", { keywords: "  " }, null, null, ctx());
    expect(missing.content[0]?.text).toContain("Missing required input: keywords.");
    const dash = await search.execute("t", { keywords: "foo -bar" }, null, null, ctx());
    expect(dash.content[0]?.text).toContain("must not start with '-'.");
    const harness = await search.execute(
      "t",
      { keywords: "foo", harness: "nope" },
      null,
      null,
      ctx(),
    );
    expect(harness.content[0]?.text).toContain("must be one of dsh, opencode, pi, all.");
  });

  test("queries the helper with the query argv shape", async () => {
    const tools = captureTools();
    const search = tools.get("vcc-brain-search-sessions");
    expect(search).toBeDefined();
    if (search === undefined) return;
    const dir = mkdtempSync(join(tmpdir(), "pi-helper-stub-"));
    const stub = join(dir, "stub-helper.sh");
    writeFileSync(stub, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    chmodSync(stub, 0o755);
    const previous = process.env.VCC_BRAIN_HELPER_BIN;
    process.env.VCC_BRAIN_HELPER_BIN = stub;
    try {
      const done = await search.execute(
        "t",
        { keywords: "restart pi", harness: "pi" },
        null,
        null,
        ctx(),
      );
      const lines = (done.content[0]?.text ?? "").split("\n").filter(line => line !== "");
      expect(lines[0]).toBe("recall-cross");
      expect(lines[1]).toBe("query");
      expect(lines).toContain("--harness");
      expect(lines).toContain("pi");
      expect(lines).toContain("--project-dir");
      expect(lines.slice(-2)).toEqual(["restart", "pi"]);
    } finally {
      if (previous === undefined) delete process.env.VCC_BRAIN_HELPER_BIN;
      else process.env.VCC_BRAIN_HELPER_BIN = previous;
    }
  });
});

describe("vcc-brain-recall-session validation", () => {
  test("rejects missing ids, dash prefixes, and bad seqs", async () => {
    const tools = captureTools();
    const recall = tools.get("vcc-brain-recall-session");
    expect(recall).toBeDefined();
    if (recall === undefined) return;
    const missing = await recall.execute("t", { sessionId: "" }, null, null, ctx());
    expect(missing.content[0]?.text).toContain("Missing required input: sessionId.");
    const dash = await recall.execute("t", { sessionId: "-x" }, null, null, ctx());
    expect(dash.content[0]?.text).toContain("must not start with '-'.");
    const seq = await recall.execute("t", { sessionId: "pi:abc", seq: "x" }, null, null, ctx());
    expect(seq.content[0]?.text).toContain("non-negative integer");
  });

  test("runHelperBinary reports missing helper without throwing", async () => {
    // Deterministic missing-binary case: a nonexistent bin path fails fast
    // with ENOENT instead of depending on whether (and how slowly) a real
    // helper answers against the real recall index.
    const previous = process.env.VCC_BRAIN_HELPER_BIN;
    process.env.VCC_BRAIN_HELPER_BIN = join(tmpdir(), "vcc-brain-no-such-helper-bin", "missing");
    try {
      const result = await runHelperBinary(
        ["recall-cross", "query", "zzz-no-match-implausible"],
        null,
      );
      expect(typeof result.exitCode).toBe("number");
      expect(typeof result.output).toBe("string");
    } finally {
      if (previous === undefined) delete process.env.VCC_BRAIN_HELPER_BIN;
      else process.env.VCC_BRAIN_HELPER_BIN = previous;
    }
  });
});

describe("helper failure and cancellation handling (R3)", () => {
  function stubHelper(script: string): { dir: string; restore: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "pi-helper-stub-"));
    const stub = join(dir, "stub-helper.sh");
    writeFileSync(stub, script);
    chmodSync(stub, 0o755);
    const previous = process.env.VCC_BRAIN_HELPER_BIN;
    process.env.VCC_BRAIN_HELPER_BIN = stub;
    return {
      dir,
      restore: () => {
        if (previous === undefined) {
          delete process.env.VCC_BRAIN_HELPER_BIN;
        } else {
          process.env.VCC_BRAIN_HELPER_BIN = previous;
        }
      },
    };
  }

  test("nonzero exits surface as failures, not clean answers", async () => {
    const stub = stubHelper("#!/bin/sh\nprintf 'partial recall\\n'\nexit 1\n");
    try {
      const tools = captureTools();
      const search = tools.get("vcc-brain-search-sessions");
      expect(search).toBeDefined();
      if (search === undefined) return;
      const done = await search.execute("t", { keywords: "whatever" }, null, null, ctx());
      expect(done.content[0]?.text).toContain("Helper failed (exit 1)");
      expect(done.content[0]?.text).toContain("partial recall");
    } finally {
      stub.restore();
    }
  });

  test("an aborted signal cancels instead of running", async () => {
    const stub = stubHelper("#!/bin/sh\nsleep 30\nexit 0\n");
    try {
      const tools = captureTools();
      const recall = tools.get("vcc-brain-recall-session");
      expect(recall).toBeDefined();
      if (recall === undefined) return;
      const controller = new AbortController();
      controller.abort();
      const done = await recall.execute(
        "t",
        { sessionId: "pi:abc" },
        controller.signal,
        null,
        ctx(),
      );
      expect(done.content[0]?.text).toContain("cancelled");
    } finally {
      stub.restore();
    }
  });

  test("oversized output fails with a truncation diagnostic", async () => {
    const stub = stubHelper("#!/bin/sh\nhead -c 5000000 /dev/zero | tr '\\0' 'x'\n");
    try {
      const result = await runHelperBinary(["recall-cross", "query", "x"], null);
      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain("exceeded");
      expect(result.output).toContain("Narrow the request");
    } finally {
      stub.restore();
    }
  }, 60000);
});

test("recall-session validates range inputs and passes range argv", async () => {
  const tools = captureTools();
  const recall = tools.get("vcc-brain-recall-session");
  expect(recall).toBeDefined();
  if (recall === undefined) return;
  const dir = mkdtempSync(join(tmpdir(), "pi-helper-stub-"));
  const stub = join(dir, "stub-helper.sh");
  writeFileSync(stub, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
  chmodSync(stub, 0o755);
  const previous = process.env.VCC_BRAIN_HELPER_BIN;
  process.env.VCC_BRAIN_HELPER_BIN = stub;
  try {
    const badFrom = await recall.execute(
      "t",
      { sessionId: "pi:abc", fromSeq: "x" },
      null,
      null,
      ctx(),
    );
    expect(badFrom.content[0]?.text).toContain("fromSeq must be a non-negative integer");
    const dangling = await recall.execute(
      "t",
      { sessionId: "pi:abc", toSeq: "5" },
      null,
      null,
      ctx(),
    );
    expect(dangling.content[0]?.text).toContain("required with toSeq");
    const conflict = await recall.execute(
      "t",
      { sessionId: "pi:abc", seq: "1", fromSeq: "2" },
      null,
      null,
      ctx(),
    );
    expect(conflict.content[0]?.text).toContain("cannot be combined");
    const ranged = await recall.execute(
      "t",
      { sessionId: "pi:abc", fromSeq: "201", toSeq: "250" },
      null,
      null,
      ctx(),
    );
    const lines = (ranged.content[0]?.text ?? "").split("\n").filter(line => line !== "");
    expect(lines.slice(0, 2)).toEqual(["recall-cross", "recall"]);
    expect(lines).toContain("pi:abc");
    expect(lines).toContain("--from-seq");
    expect(lines).toContain("--to-seq");
    expect(lines.slice(-4)).toEqual(["--from-seq", "201", "--to-seq", "250"]);
  } finally {
    if (previous === undefined) {
      delete process.env.VCC_BRAIN_HELPER_BIN;
    } else {
      process.env.VCC_BRAIN_HELPER_BIN = previous;
    }
  }
});

test("aborting during an active run cancels the helper child", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-helper-stub-"));
  const stub = join(dir, "stub-helper.sh");
  writeFileSync(stub, "#!/bin/sh\nsleep 30\nexit 0\n");
  chmodSync(stub, 0o755);
  const previous = process.env.VCC_BRAIN_HELPER_BIN;
  process.env.VCC_BRAIN_HELPER_BIN = stub;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  try {
    const result = await runHelperBinary(["recall-cross", "query", "x"], {
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.output).toContain("cancelled");
    // The sleeping child was killed, not awaited to its 30s exit.
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    clearTimeout(timer);
    if (previous === undefined) {
      delete process.env.VCC_BRAIN_HELPER_BIN;
    } else {
      process.env.VCC_BRAIN_HELPER_BIN = previous;
    }
  }
}, 15000);
