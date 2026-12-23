import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { NodeChildProcessSpawner, NodeFileSystem, NodePath } from "@effect/platform-node";
import { isCacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import { runCli } from "../src/cli.ts";
import { telemetryHarvest } from "../src/commands/telemetry/harvest.ts";
import { NpmRegistry } from "../src/npm-registry.ts";
import type { CliContext, CliResult } from "../src/utils.ts";
import { makeGitRunnerLayer } from "./mocks/git-runner.ts";

const USAGE = "Usage: telemetry harvest --harness dsh [--root <path>] --out <path>";
const LOG_NAME = "session.v4.jsonl.zstd";

let directory: string;
let context: CliContext;

const gitLayer = makeGitRunnerLayer(() => Effect.succeed(""));
const child = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(NodePath.layer),
);
const registry = Layer.succeed(
  NpmRegistry.Service,
  NpmRegistry.Service.of({ latestVersion: () => Effect.succeed("1.2.3") }),
);
const services = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, child, gitLayer, registry);
const harvestServices = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

beforeEach(() => {
  directory = fs.mkdtempSync(join(tmpdir(), "vcc-brain-telemetry-cli-"));
  context = {
    cwd: join(directory, "project"),
    home: join(directory, "home"),
    xdgConfigHome: null,
    version: "1.2.3",
  };
  fs.mkdirSync(context.cwd, { recursive: true });
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function executeCli(arguments_: string[]): Promise<CliResult> {
  return Effect.runPromise(runCli(arguments_, context).pipe(Effect.provide(services)));
}

function writeDefaultSession() {
  const dir = join(context.home, ".dsh", "sessions", "--proj", "ses-1");
  fs.mkdirSync(dir, { recursive: true });
  const events = [
    { type: "session", version: 4, id: "ses-1", createdAt: 10, cwd: "/tmp/p" },
    {
      type: "system/message",
      seq: 0,
      time: 100,
      surfaceOp: "append",
      data: {
        message: { id: "s", role: "system", content: [{ type: "text", text: "Sys prompt." }] },
      },
    },
    {
      type: "request/header",
      seq: 1,
      time: 101,
      data: { header: { config: { provider: "p", model: "m" } } },
    },
    {
      type: "assistant/message",
      seq: 2,
      time: 2000,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "Hello." }],
          source: { kind: "model", provider: "p", model: "m" },
        },
        usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 100 },
      },
    },
  ];
  const raw = `${events.map(event => JSON.stringify(event)).join("\n")}\n`;
  fs.writeFileSync(join(dir, LOG_NAME), zstdCompressSync(Buffer.from(raw, "utf8")));
}

test("telemetry harvest CLI writes validated JSONL to --out and prints counts", async () => {
  writeDefaultSession();
  const out = join(directory, "nested", "harvest", "steps.jsonl");
  const result = await executeCli(["telemetry", "harvest", "--harness", "dsh", "--out", out]);

  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("Files read: 1");
  expect(result.output).toContain("Files skipped: 0");
  expect(result.output).toContain("Steps harvested: 1");
  expect(result.output).toContain("Steps skipped: 0");
  expect(result.output).toContain("Corrupt lines: 0");

  const raw = fs.readFileSync(out, "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  const lines = raw.trim().split("\n");
  expect(lines).toHaveLength(1);
  const parsed: unknown = JSON.parse(lines[0] ?? "");
  expect(isCacheStepReceipt(parsed)).toBe(true);
  if (isCacheStepReceipt(parsed)) {
    expect(parsed.sessionId).toBe("ses-1");
    expect(parsed.modelKey).toBe("p/m");
    expect(parsed.cacheRead).toBe(100);
  }

  await executeCli(["telemetry", "harvest", "--harness", "dsh", "--out", out]);
  expect(fs.readFileSync(out, "utf8")).toBe(raw);
});

test("telemetryHarvest supports explicit root and writes an empty file when root is missing", async () => {
  const customRoot = join(directory, "custom-sessions");
  fs.mkdirSync(customRoot, { recursive: true });
  const emptyOut = join(directory, "empty.jsonl");
  const emptyResult = await Effect.runPromise(
    telemetryHarvest(context, "dsh", customRoot, emptyOut).pipe(Effect.provide(harvestServices)),
  );
  expect(emptyResult.exitCode).toBe(0);
  expect(fs.readFileSync(emptyOut, "utf8")).toBe("");

  const missingRootOut = join(directory, "missing-root.jsonl");
  const missingResult = await executeCli([
    "telemetry",
    "harvest",
    "--harness",
    "dsh",
    "--root",
    join(directory, "does-not-exist"),
    "--out",
    missingRootOut,
  ]);
  expect(missingResult.exitCode).toBe(0);
  expect(fs.readFileSync(missingRootOut, "utf8")).toBe("");
  expect(missingResult.output).toContain("Files read: 0");
});

test("telemetry harvest lists skipped files and reasons in summary output", async () => {
  const badDir = join(context.home, ".dsh", "sessions", "--proj", "bad");
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(join(badDir, LOG_NAME), "not zstd");

  const out = join(directory, "skipped.jsonl");
  const result = await executeCli(["telemetry", "harvest", "--harness", "dsh", "--out", out]);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("Files read: 0");
  expect(result.output).toContain("Files skipped: 1");
  expect(result.output).toContain("no-zstd-frames");
});

test("telemetry harvest rejects invalid arguments with exit code 2 and usage", async () => {
  const out = join(directory, "out.jsonl");
  const cases: string[][] = [
    ["telemetry"],
    ["telemetry", "unknown"],
    ["telemetry", "harvest"],
    ["telemetry", "harvest", "--harness", "dsh"],
    ["telemetry", "harvest", "--out", out],
    ["telemetry", "harvest", "--harness", "opencode", "--out", out],
    ["telemetry", "harvest", "--harness", "pi", "--out", out],
    ["telemetry", "harvest", "--harness", "all", "--out", out],
    ["telemetry", "harvest", "--harness", "--out", out],
    ["telemetry", "harvest", "--harness", "dsh", "--out", "--root"],
    ["telemetry", "harvest", "--harness", "dsh", "--root", "--out", out],
    ["telemetry", "harvest", "--harness", "dsh", "--out", out, "extra"],
    ["telemetry", "harvest", "--harness", "dsh", "--out", out, "--bogus"],
    ["telemetry", "harvest", "--harness", "dsh", "--out", out, "--out", out],
    ["telemetry", "harvest", "--harness", "dsh", "--harness", "dsh", "--out", out],
  ];
  for (const args of cases) {
    const result = await executeCli(args);
    expect(result.exitCode, JSON.stringify(args)).toBe(2);
    expect(result.output).toContain(USAGE);
  }
  expect(fs.existsSync(out)).toBe(false);
});

test("telemetry harvest surfaces non-directory --root failures with exit code 1", async () => {
  const fileRoot = join(directory, "a-file");
  fs.writeFileSync(fileRoot, "not a directory");
  const out = join(directory, "never.jsonl");
  const result = await executeCli([
    "telemetry",
    "harvest",
    "--harness",
    "dsh",
    "--root",
    fileRoot,
    "--out",
    out,
  ]);
  expect(result.exitCode).toBe(1);
  expect(fs.existsSync(out)).toBe(false);
});

test("help lists telemetry harvest", async () => {
  const help = await executeCli(["help"]);
  expect(help.exitCode).toBe(0);
  expect(help.output).toMatch(/^telemetry harvest\s+Harvest per-step cache telemetry/m);
});

test("telemetry harvest CLI survives negative out-of-range timestamps with exit code 0", async () => {
  writeDefaultSession();
  const badDir = join(context.home, ".dsh", "sessions", "--proj", "ses-badtime");
  fs.mkdirSync(badDir, { recursive: true });
  const events = [
    { type: "session", version: 4, id: "ses-badtime", createdAt: 10, cwd: "/tmp/p" },
    {
      type: "assistant/message",
      seq: 0,
      time: -1e16,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "bad",
          role: "assistant",
          content: [{ type: "text", text: "Clock broken." }],
        },
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    },
    {
      type: "assistant/message",
      seq: 1,
      time: 2000,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 2,
        message: { id: "ok", role: "assistant", content: [{ type: "text", text: "Fine." }] },
        usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 20 },
      },
    },
  ];
  const raw = `${events.map(event => JSON.stringify(event)).join("\n")}\n`;
  fs.writeFileSync(join(badDir, LOG_NAME), zstdCompressSync(Buffer.from(raw, "utf8")));

  const out = join(directory, "survived.jsonl");
  const result = await executeCli(["telemetry", "harvest", "--harness", "dsh", "--out", out]);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("Files read: 2");
  expect(result.output).toContain("Steps skipped: 1");
  expect(fs.existsSync(out)).toBe(true);
  const lines = fs.readFileSync(out, "utf8").trim().split("\n");
  expect(lines).toHaveLength(2);
});
