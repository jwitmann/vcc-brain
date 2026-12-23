import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";

import { NodeChildProcessSpawner, NodeFileSystem, NodePath } from "@effect/platform-node";
import { isCacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import { runCli } from "../src/cli.ts";
import { defaultPiSessionsRoot } from "../src/commands/recall-cross/pi.ts";
import { telemetryHarvest } from "../src/commands/telemetry/harvest.ts";
import { NpmRegistry } from "../src/npm-registry.ts";
import type { CliContext, CliResult } from "../src/utils.ts";
import { makeGitRunnerLayer } from "./mocks/git-runner.ts";

const USAGE = "Usage: telemetry harvest --harness dsh|opencode|pi [--root <path>] --out <path>";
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
}, 30_000);

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
}, 30_000);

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
}, 30_000);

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
}, 30_000);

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
}, 30_000);

test("telemetry harvest rejects invalid arguments with exit code 2 and usage", async () => {
  const out = join(directory, "out.jsonl");
  const cases: string[][] = [
    ["telemetry"],
    ["telemetry", "unknown"],
    ["telemetry", "harvest"],
    ["telemetry", "harvest", "--harness", "dsh"],
    ["telemetry", "harvest", "--out", out],
    ["telemetry", "harvest", "--harness", "unknown-host", "--out", out],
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
}, 30_000);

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
}, 30_000);

test("telemetry harvest --harness opencode reads opencode.db from default or custom --root", async () => {
  const defaultDir = join(context.home, ".local", "share", "opencode");
  fs.mkdirSync(defaultDir, { recursive: true });
  const makeDb = (path: string, sessionId: string) => {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
    `);
    db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "m1",
      sessionId,
      "assistant",
      1,
      1000,
      1000,
      JSON.stringify({
        model: { id: "m", providerID: "p" },
        content: [{ type: "text", text: "hi" }],
        cost: 0,
        tokens: { input: 10, output: 2, cache: { read: 50, write: 0 } },
        time: { created: 1000, completed: 1500 },
      }),
    );
    db.close();
  };
  makeDb(join(defaultDir, "opencode.db"), "ses_cli_default");

  const defaultOut = join(directory, "oc-default.jsonl");
  const defaultResult = await executeCli([
    "telemetry",
    "harvest",
    "--harness",
    "opencode",
    "--out",
    defaultOut,
  ]);
  expect(defaultResult.exitCode).toBe(0);
  expect(defaultResult.output).toContain("Files read: 1");
  expect(defaultResult.output).toContain("Steps harvested: 1");
  expect(defaultResult.output).toContain("Duplicate sessions skipped: 0");
  const defaultLine = JSON.parse(fs.readFileSync(defaultOut, "utf8").trim()) as unknown;
  expect(isCacheStepReceipt(defaultLine)).toBe(true);
  if (isCacheStepReceipt(defaultLine)) {
    expect(defaultLine.harness).toBe("opencode");
    expect(defaultLine.source).toBe("history");
    expect(defaultLine.sessionId).toBe("ses_cli_default");
  }

  const customRoot = join(directory, "custom-oc-root");
  fs.mkdirSync(customRoot, { recursive: true });
  makeDb(join(customRoot, "opencode.db"), "ses_cli_custom");
  const customOut = join(directory, "oc-custom.jsonl");
  const customResult = await executeCli([
    "telemetry",
    "harvest",
    "--harness",
    "opencode",
    "--root",
    customRoot,
    "--out",
    customOut,
  ]);
  expect(customResult.exitCode).toBe(0);
  const customLine = JSON.parse(fs.readFileSync(customOut, "utf8").trim()) as unknown;
  expect(isCacheStepReceipt(customLine) && customLine.sessionId).toBe("ses_cli_custom");

  // Missing default root returns exit 0 with zero files and empty output file
  fs.rmSync(defaultDir, { recursive: true, force: true });
  const missingOut = join(directory, "oc-missing.jsonl");
  const missingResult = await executeCli([
    "telemetry",
    "harvest",
    "--harness",
    "opencode",
    "--out",
    missingOut,
  ]);
  expect(missingResult.exitCode).toBe(0);
  expect(missingResult.output).toContain("Files read: 0");
  expect(fs.readFileSync(missingOut, "utf8")).toBe("");
}, 30_000);

test("telemetry harvest --harness pi reads Pi sessions from default or custom --root", async () => {
  const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    delete process.env.PI_CODING_AGENT_DIR;
    const writePiSession = (root: string, fileName: string, sessionId: string) => {
      fs.mkdirSync(root, { recursive: true });
      const lines = [
        {
          type: "session",
          version: 3,
          id: sessionId,
          timestamp: "2026-11-29T07:58:00.000Z",
          cwd: context.cwd,
        },
        {
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-11-29T07:58:01.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Pi answer." }],
            timestamp: 1_000_000,
            provider: "pi-prov",
            model: "pi-model",
            stopReason: "stop",
            usage: {
              input: 11,
              output: 3,
              cacheRead: 90,
              cacheWrite: 0,
              totalTokens: 104,
              cost: { total: 0.0012 },
            },
          },
        },
      ];
      fs.writeFileSync(
        join(root, fileName),
        `${lines.map(line => JSON.stringify(line)).join("\n")}\n`,
      );
    };

    expect(defaultPiSessionsRoot(context.home)).toBe(`${context.home}/.pi/agent/sessions`);
    writePiSession(defaultPiSessionsRoot(context.home), "s-default.jsonl", "pi-default");
    const defaultOut = join(directory, "pi-default.jsonl");
    const defaultResult = await executeCli([
      "telemetry",
      "harvest",
      "--harness",
      "pi",
      "--out",
      defaultOut,
    ]);
    expect(defaultResult.exitCode).toBe(0);
    expect(defaultResult.output).toContain("Files read: 1");
    expect(defaultResult.output).toContain("Steps harvested: 1");
    const parsedDefault: unknown = JSON.parse(fs.readFileSync(defaultOut, "utf8").trim());
    expect(isCacheStepReceipt(parsedDefault)).toBe(true);
    if (isCacheStepReceipt(parsedDefault)) {
      expect(parsedDefault.harness).toBe("pi");
      expect(parsedDefault.source).toBe("history");
      expect(parsedDefault.sessionId).toBe("pi-default");
      expect(parsedDefault.costUsd).toBe(0.0012);
      expect(parsedDefault.modelKey).toBe("pi-prov/pi-model");
      expect(parsedDefault.seq).toBeNull();
    }

    const customRoot = join(directory, "custom-pi-root");
    writePiSession(customRoot, "s-custom.jsonl", "pi-custom-sid");
    const customOut = join(directory, "pi-custom-out.jsonl");
    const customResult = await executeCli([
      "telemetry",
      "harvest",
      "--harness",
      "pi",
      "--root",
      customRoot,
      "--out",
      customOut,
    ]);
    expect(customResult.exitCode).toBe(0);
    const parsedCustom: unknown = JSON.parse(fs.readFileSync(customOut, "utf8").trim());
    expect(isCacheStepReceipt(parsedCustom) && parsedCustom.sessionId).toBe("pi-custom-sid");

    fs.rmSync(customRoot, { recursive: true, force: true });
    const missingOut = join(directory, "pi-missing.jsonl");
    const missingResult = await executeCli([
      "telemetry",
      "harvest",
      "--harness",
      "pi",
      "--root",
      customRoot,
      "--out",
      missingOut,
    ]);
    expect(missingResult.exitCode).toBe(0);
    expect(missingResult.output).toContain("Files read: 0");
    expect(fs.readFileSync(missingOut, "utf8")).toBe("");

    const overrideAgentDir = join(directory, "pi-agent-override");
    process.env.PI_CODING_AGENT_DIR = overrideAgentDir;
    expect(defaultPiSessionsRoot(context.home)).toBe(`${overrideAgentDir}/sessions`);
  } finally {
    if (previousPiAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
    }
  }
}, 30_000);

test("help lists telemetry harvest", async () => {
  const help = await executeCli(["help"]);
  expect(help.exitCode).toBe(0);
  expect(help.output).toMatch(/^telemetry harvest\s+Harvest per-step cache telemetry/m);
}, 30_000);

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
}, 30_000);
