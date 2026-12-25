import { execFile } from "node:child_process";

// Shared `vcc-brain-helper` subprocess binding (thin adapters: all sqlite
// and session-store access lives in the helper CLI; tools only validate
// input, invoke `recall-cross query|recall`, and return stdout). Single
// source for the Pi, OpenCode V2, and DeepSeek adapters — one spawn
// contract, one timeout, one truncation diagnostic.

/** Helper CLI binary invoked for cross-session recall. */
export const HELPER_BIN = "vcc-brain-helper";

/** Maximum helper runtime before termination (SIGTERM, then SIGKILL after the grace period). */
export const HELPER_TIMEOUT_MS = 60_000;

/** Grace between SIGTERM and SIGKILL when a helper ignores or cannot answer SIGTERM. */
export const HELPER_KILL_GRACE_MS = 3_000;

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
    // execFile's built-in signal handler aborts the run promptly, and its
    // timeout/kill paths only send SIGTERM once — never escalating. Own the
    // timeout and add a SIGKILL backstop after a bounded grace period.
    // A real process's `exit` event marks the child reaped so a SIGKILL
    // never targets an already-exited pid, even after abort resolved the
    // caller early.
    let aborted = false;
    let settled = false;
    let terminating = false;
    let timedOut = false;
    const state: {
      child: ReturnType<typeof execFile> | null;
      timeout: NodeJS.Timeout | null;
      kill: NodeJS.Timeout | null;
      exited: boolean;
    } = { child: null, timeout: null, kill: null, exited: false };
    const clearTimer = (timer: NodeJS.Timeout | null) => {
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
    const terminate = () => {
      if (terminating) {
        return;
      }
      terminating = true;
      try {
        state.child?.kill("SIGTERM");
      } catch {
        // Child already gone; exit/close events settle the run.
      }
      state.kill = setTimeout(() => {
        if (!state.exited) {
          try {
            state.child?.kill("SIGKILL");
          } catch {
            // Child exited between timer and signal delivery.
          }
        }
      }, HELPER_KILL_GRACE_MS);
      state.kill.unref();
    };
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    state.child = execFile(
      bin,
      [...argument_],
      { maxBuffer: HELPER_MAX_BUFFER_BYTES, signal },
      (error, stdout, stderr) => {
        // Timeout already resolved the caller; keep the SIGKILL backstop armed.
        if (timedOut) {
          return;
        }
        settled = true;
        clearTimer(state.timeout);
        signal?.removeEventListener("abort", onAbort);
        // execFile's own signal listener may invoke this callback before
        // `onAbort` runs (and removing `onAbort` then skips it entirely), so
        // arm the SIGKILL backstop here on cancellation as well.
        const cancelled =
          aborted || signal?.aborted === true || (error !== null && error.name === "AbortError");
        if (cancelled) {
          terminate();
        }
        if (typeof state.child?.on !== "function" || state.exited) {
          // Unit-test doubles without EventEmitter surface: callback means exit.
          state.exited = true;
          clearTimer(state.kill);
        }
        if (cancelled) {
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
    if (typeof state.child?.on === "function") {
      state.child.on("exit", () => {
        state.exited = true;
        clearTimer(state.kill);
      });
    }
    if (settled) {
      return;
    }
    state.timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      // Resolve without waiting for execFile's `close` callback: a grandchild
      // inheriting stdout/stderr can hold pipes open past process exit. Never
      // report a timed-out run as exit 0 even if SIGTERM triggered exit(0).
      timedOut = true;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      terminate();
      state.child?.stdout?.destroy();
      state.child?.stderr?.destroy();
      resolve({
        exitCode: 2,
        output: `Helper timed out after ${HELPER_TIMEOUT_MS} ms and was terminated.`,
        cancelled: false,
      });
    }, HELPER_TIMEOUT_MS);
    state.timeout.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) {
      onAbort();
    }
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
