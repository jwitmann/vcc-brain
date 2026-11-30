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

export type HelperRunResult = {
  readonly exitCode: number;
  readonly output: string;
};

// Spawn the helper CLI and capture its output. Stderr wins on failure;
// stdout wins on success. `VCC_BRAIN_HELPER_BIN` overrides the binary for
// development installs and tests. Exported for tests.
export function runHelperBinary(argument_: readonly string[]): Promise<HelperRunResult> {
  const bin = process.env.VCC_BRAIN_HELPER_BIN ?? HELPER_BIN;
  return new Promise(resolve => {
    execFile(bin, [...argument_], { timeout: HELPER_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, output: stdout });
        return;
      }
      const exitCode = typeof error.code === "number" ? error.code : 2;
      if (exitCode !== 0 && stderr !== "") {
        resolve({ exitCode, output: stderr });
        return;
      }
      resolve({ exitCode, output: stdout !== "" ? stdout : error.message });
    });
  });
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
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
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
        const result = await runHelperBinary(invocation);
        return { content: [{ type: "text", text: result.output }], details: null };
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
      + "(like pi:<id>, dsh:<uuid>, or opencode:ses_...), optionally a single turn by sequence number. "
      + "Use vcc-brain-recall (not this tool) for the current conversation.",
    parameters: Type.Object({
      sessionId: Type.String(),
      seq: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
      const input = params as { readonly sessionId?: unknown; readonly seq?: unknown };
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
      const invocation = ["recall-cross", "recall", input.sessionId.trim()];
      if (sequence !== null) {
        invocation.push("--seq", sequence);
      }
      try {
        const result = await runHelperBinary(invocation);
        return { content: [{ type: "text", text: result.output }], details: null };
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
