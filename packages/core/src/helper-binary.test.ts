import { beforeEach, expect, test, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

import { execFile } from "node:child_process";

import {
  HELPER_BIN,
  HELPER_MAX_BUFFER_BYTES,
  HELPER_TIMEOUT_MS,
  helperReply,
  runHelperBinary,
} from "./helper-binary.ts";

const execFileMock = vi.mocked(execFile);

type ExecCallback = (
  error: (Error & { readonly code?: unknown }) | null,
  stdout: string,
  stderr: string,
) => void;

function complete(
  error: (Error & { readonly code?: unknown }) | null,
  stdout: string,
  stderr: string,
): void {
  const call = execFileMock.mock.calls[0];
  if (call === undefined) throw new Error("execFile was not called");
  (call[3] as ExecCallback)(error, stdout, stderr);
}

beforeEach(() => {
  execFileMock.mockReset();
});

test("constants carry the shared spawn contract", () => {
  expect(HELPER_BIN).toBe("vcc-brain-helper");
  expect(HELPER_TIMEOUT_MS).toBe(60_000);
  expect(HELPER_MAX_BUFFER_BYTES).toBe(4 * 1024 * 1024);
});

test("success resolves stdout with exit 0", async () => {
  const pending = runHelperBinary(["recall-cross", "query", "x"], null);
  complete(null, "rows\n", "");
  expect(await pending).toEqual({ exitCode: 0, output: "rows\n", cancelled: false });
  const options = execFileMock.mock.calls[0]?.[2] as {
    readonly timeout?: unknown;
    readonly maxBuffer?: unknown;
    readonly signal?: unknown;
  };
  expect(options.timeout).toBe(HELPER_TIMEOUT_MS);
  expect(options.maxBuffer).toBe(HELPER_MAX_BUFFER_BYTES);
  expect(options.signal).toBe(undefined);
});

test("nonzero exit resolves stderr, never throws", async () => {
  const pending = runHelperBinary(["recall-cross", "query", "x"], null);
  const error = new Error("exit 1") as Error & { code?: unknown };
  error.code = 1;
  complete(error, "partial\n", "index missing\n");
  expect(await pending).toEqual({ exitCode: 1, output: "index missing\n", cancelled: false });
});

test("buffer overflow resolves a truncation diagnostic for both node codes", async () => {
  for (const code of ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ENOBUFS"]) {
    execFileMock.mockReset();
    const pending = runHelperBinary(["recall-cross", "query", "x"], null);
    const error = new Error("maxbuffer") as Error & { code?: unknown };
    error.code = code;
    complete(error, "", "");
    const result = await pending;
    expect(result.cancelled).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("discarded");
    expect(result.output).toContain("--from-seq");
  }
});

test("empty stdout on failure falls back to the error message", async () => {
  const pending = runHelperBinary(["recall-cross", "query", "x"], null);
  const error = new Error("boom") as Error & { code?: unknown };
  error.code = 2;
  complete(error, "", "");
  expect(await pending).toEqual({ exitCode: 2, output: "boom", cancelled: false });
});

test("pre-aborted signal resolves cancelled without spawning", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runHelperBinary(["recall-cross", "query", "x"], {
    signal: controller.signal,
  });
  expect(result).toEqual({
    exitCode: -1,
    output: "Helper call cancelled.",
    cancelled: true,
  });
  expect(execFileMock).not.toHaveBeenCalled();
});

test("non-signal shims are ignored rather than crashing spawn", async () => {
  const pending = runHelperBinary(["recall-cross", "query", "x"], { signal: { nope: true } });
  complete(null, "ok\n", "");
  expect(await pending).toEqual({ exitCode: 0, output: "ok\n", cancelled: false });
});

test("VCC_BRAIN_HELPER_BIN overrides the binary", async () => {
  const previous = process.env.VCC_BRAIN_HELPER_BIN;
  process.env.VCC_BRAIN_HELPER_BIN = "/tmp/stub-helper";
  try {
    const pending = runHelperBinary(["version"], null);
    complete(null, "stub\n", "");
    await pending;
    expect(execFileMock.mock.calls[0]?.[0]).toBe("/tmp/stub-helper");
  } finally {
    if (previous === undefined) delete process.env.VCC_BRAIN_HELPER_BIN;
    else process.env.VCC_BRAIN_HELPER_BIN = previous;
  }
});

test("helperReply treats cancellation and failures as failures", () => {
  expect(helperReply({ exitCode: -1, output: "Helper call cancelled.", cancelled: true })).toBe(
    "Helper call cancelled.",
  );
  expect(helperReply({ exitCode: 1, output: "bad index", cancelled: false })).toBe(
    "Helper failed (exit 1): bad index",
  );
  expect(helperReply({ exitCode: 0, output: "rows", cancelled: false })).toBe("rows");
});
