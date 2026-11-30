import { execFile } from "node:child_process";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Cross-session recall tools for the Pi adapter: thin helper-subprocess
// bindings, mirroring packages/opencode-v2/src/tool.ts (and the DeepSeek
// adapter). All sqlite and session-store access lives in the
// `vcc-brain-helper` CLI; the tools only validate input, invoke
// `recall-cross query|recall`, and return stdout. Pi results require one
// `vcc-brain-helper recall-cross index` run on this machine first.

export const HELPER_BIN = "vcc-brain-helper";

export const HELPER_TIMEOUT_MS = 60_000;

// Explicit bound on helper stdout/stderr (R3). Recall output is bounded by
// the seq-range contract, but a corrupt index or a future unbounded path
// must fail with a truncation diagnostic instead of crashing the tool
// host with the platform default.
export const HELPER_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type HelperRunResult = {
  readonly exitCode: number;
  readonly output: string;
  readonly cancelled: boolean;
};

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
  options: { readonly signal: unknown } | null,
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

const SEARCH_HARNESSES = ["dsh", "opencode", "pi", "all"] as const;

function projectOf(context: ExtensionContext): string {
  const cwd = (context as { readonly cwd?: unknown }).cwd;
  return typeof cwd === "string" && cwd !== "" ? cwd : ".";
}

export function registerPiSearchSession(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "vcc-brain-search-sessions",
    label: "VCC Brain Search Sessions",
    description:
      "Search OTHER sessions (cross-session recall) for keywords, scoped to this project plus mutual peers. "
      + "Returns matching turns with stored session ids (like pi:<id>, dsh:<uuid>, or opencode:ses_...); "
      + "call vcc-brain-recall-session to restore a session's full turns. "
      + "Use vcc-brain-search (not this tool) for the current conversation. "
      + "Results require one `vcc-brain-helper recall-cross index` run on this machine first.",
    parameters: Type.Object({
      keywords: Type.String(),
      harness: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const input = params as { readonly keywords?: unknown; readonly harness?: unknown };
      if (typeof input.keywords !== "string" || input.keywords.trim() === "") {
        return {
          content: [{ type: "text", text: "Missing required input: keywords." }],
          details: null,
        };
      }
      const words = input.keywords.trim().split(/\s+/);
      if (words.some(word => word.startsWith("-"))) {
        return {
          content: [{ type: "text", text: "Invalid input: keywords must not start with '-'." }],
          details: null,
        };
      }
      const project = projectOf(ctx);
      const invocation = ["recall-cross", "query", "--project", project, "--project-dir", project];
      if (input.harness !== undefined && input.harness !== "") {
        if (
          typeof input.harness !== "string"
          || !(SEARCH_HARNESSES as readonly string[]).includes(input.harness)
        ) {
          return {
            content: [
              {
                type: "text",
                text: "Invalid input: harness must be one of dsh, opencode, pi, all.",
              },
            ],
            details: null,
          };
        }
        invocation.push("--harness", input.harness);
      }
      invocation.push(...words);
      try {
        const result = await runHelperBinary(invocation, { signal });
        return { content: [{ type: "text", text: helperReply(result) }], details: null };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: "Could not run the recall index. Is vcc-brain-helper installed?",
            },
          ],
          details: null,
        };
      }
    },
  });
}

export function registerPiRecallSession(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "vcc-brain-recall-session",
    label: "VCC Brain Recall Session",
    description:
      "Restore the full turns of one indexed past session by its stored session id "
      + "(like pi:<id>, dsh:<uuid>, or opencode:ses_...), optionally a single turn by sequence number "
      + "or a seq range via fromSeq/toSeq (e.g. the next fromSeq a truncated pull reports). "
      + "Unspecified pulls return the first 200 turns with range, total, and continuation metadata. "
      + "Use vcc-brain-recall (not this tool) for the current conversation.",
    parameters: Type.Object({
      sessionId: Type.String(),
      seq: Type.Optional(Type.String()),
      fromSeq: Type.Optional(Type.String()),
      toSeq: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, _ctx) => {
      const input = params as {
        readonly sessionId?: unknown;
        readonly seq?: unknown;
        readonly fromSeq?: unknown;
        readonly toSeq?: unknown;
      };
      if (typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
        return {
          content: [{ type: "text", text: "Missing required input: sessionId." }],
          details: null,
        };
      }
      if (input.sessionId.trim().startsWith("-")) {
        return {
          content: [{ type: "text", text: "Invalid input: sessionId must not start with '-'." }],
          details: null,
        };
      }
      let sequence: string | null = null;
      if (input.seq !== undefined && input.seq !== null && String(input.seq) !== "") {
        if (!/^\d+$/.test(String(input.seq).trim())) {
          return {
            content: [{ type: "text", text: "Invalid input: seq must be a non-negative integer." }],
            details: null,
          };
        }
        sequence = String(input.seq).trim();
      }
      let fromSeq: string | null = null;
      let toSeq: string | null = null;
      if (
        (input.fromSeq !== undefined && input.fromSeq !== null && String(input.fromSeq) !== "")
        || (input.toSeq !== undefined && input.toSeq !== null && String(input.toSeq) !== "")
      ) {
        if (
          input.fromSeq === undefined
          || input.fromSeq === null
          || String(input.fromSeq).trim() === ""
          || !/^\d+$/.test(String(input.fromSeq).trim())
        ) {
          return {
            content: [
              {
                type: "text",
                text: "Invalid input: fromSeq must be a non-negative integer and is required with toSeq.",
              },
            ],
            details: null,
          };
        }
        fromSeq = String(input.fromSeq).trim();
        if (input.toSeq !== undefined && input.toSeq !== null && String(input.toSeq) !== "") {
          if (!/^\d+$/.test(String(input.toSeq).trim())) {
            return {
              content: [
                { type: "text", text: "Invalid input: toSeq must be a non-negative integer." },
              ],
              details: null,
            };
          }
          toSeq = String(input.toSeq).trim();
        }
      }
      if (sequence !== null && (fromSeq !== null || toSeq !== null)) {
        return {
          content: [
            { type: "text", text: "Invalid input: seq cannot be combined with fromSeq/toSeq." },
          ],
          details: null,
        };
      }
      const invocation = ["recall-cross", "recall", input.sessionId.trim()];
      if (sequence !== null) {
        invocation.push("--seq", sequence);
      } else if (fromSeq !== null) {
        invocation.push("--from-seq", fromSeq);
        if (toSeq !== null) {
          invocation.push("--to-seq", toSeq);
        }
      }
      try {
        const result = await runHelperBinary(invocation, { signal });
        return { content: [{ type: "text", text: helperReply(result) }], details: null };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: "Could not run the recall index. Is vcc-brain-helper installed?",
            },
          ],
          details: null,
        };
      }
    },
  });
}

export function registerPiCrossSessionRecall(pi: ExtensionAPI): void {
  registerPiSearchSession(pi);
  registerPiRecallSession(pi);
}
