import { execFile } from "node:child_process";

// Shared `vcc-brain-helper` subprocess binding (thin adapters: all sqlite
// and session-store access lives in the helper CLI; tools only validate
// input, invoke `recall-cross query|recall`, and return stdout). Single
// source for the Pi, OpenCode V2, and DeepSeek adapters — one spawn
// contract, one timeout, one truncation diagnostic.

/** Helper CLI binary invoked for cross-session recall. */
export const HELPER_BIN = "vcc-brain-helper";

/** Cooperative timeout for one helper invocation. */
export const HELPER_TIMEOUT_MS = 60_000;

// Explicit bound on helper stdout/stderr. Recall output is bounded by the
// seq-range contract, but a corrupt index or a future unbounded path must
// fail with a truncation diagnostic instead of crashing the tool host with
// the platform default.
export const HELPER_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type HelperRunResult = {
  readonly exitCode: number;
  readonly output: string;
  readonly cancelled: boolean;
};

export type HelperRunOptions = {
  readonly signal: unknown;
} | null;

// Only a genuine AbortSignal rides into the child: anything else (host
// shims, test doubles) is ignored rather than crashing spawn validation.
function asAbortSignal(value: unknown): AbortSignal | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const candidate = value as { readonly aborted?: unknown; readonly addEventListener?: unknown };
  return typeof candidate.aborted === "boolean" && typeof candidate.addEventListener === "function"
    ? (value as AbortSignal)
    : undefined;
}

function isBufferOverflow(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  // Node reports an exceeded execFile maxBuffer as
  // ERR_CHILD_PROCESS_STDIO_MAXBUFFER (older surfaces used ENOBUFS).
  return code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || code === "ENOBUFS";
}

// Spawn the helper CLI and capture its output. Stderr wins on failure;
// stdout wins on success. `VCC_BRAIN_HELPER_BIN` overrides the binary for
// development installs and tests. A nonzero exit is a failure, never
// normal recall: callers surface it with the exit code instead of
// presenting partial stdout as a clean answer. Exported for tests.
export function runHelperBinary(
  argument_: readonly string[],
  options: HelperRunOptions,
): Promise<HelperRunResult> {
  const bin = process.env.VCC_BRAIN_HELPER_BIN ?? HELPER_BIN;
  const signal = asAbortSignal(options?.signal);
  if (signal?.aborted === true) {
    return Promise.resolve({ exitCode: -1, output: "Helper call cancelled.", cancelled: true });
  }
  return new Promise(resolve => {
    execFile(
      bin,
      [...argument_],
      { timeout: HELPER_TIMEOUT_MS, maxBuffer: HELPER_MAX_BUFFER_BYTES, signal },
      (error, stdout, stderr) => {
        if (error !== null && (signal?.aborted === true || error.name === "AbortError")) {
          resolve({ exitCode: -1, output: "Helper call cancelled.", cancelled: true });
          return;
        }
        if (error === null) {
          resolve({ exitCode: 0, output: stdout, cancelled: false });
          return;
        }
        if (isBufferOverflow(error)) {
          resolve({
            exitCode: typeof error.code === "number" ? error.code : 2,
            output:
              `Helper output exceeded ${HELPER_MAX_BUFFER_BYTES} bytes and was discarded. `
              + "Narrow the request (query keywords, recall --seq/--from-seq) and retry.",
            cancelled: false,
          });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 2;
        if (exitCode !== 0 && stderr !== "") {
          resolve({ exitCode, output: stderr, cancelled: false });
          return;
        }
        resolve({ exitCode, output: stdout !== "" ? stdout : error.message, cancelled: false });
      },
    );
  });
}

// Tool-visible reply for a helper run. Cancellation and nonzero exits are
// failures, never clean answers: partial stdout on a failed run must not
// present as a complete recall.
export function helperReply(result: HelperRunResult): string {
  if (result.cancelled) {
    return result.output;
  }
  if (result.exitCode !== 0) {
    return `Helper failed (exit ${result.exitCode}): ${result.output}`;
  }
  return result.output;
}
