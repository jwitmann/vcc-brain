import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { helperReply, runHelperBinary } from "@jwitmann/vcc-brain-core/helper-binary";
import { scrubToolContent } from "@jwitmann/vcc-brain-core/redact";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { Type } from "typebox";

import { loadPiRedactPolicy } from "./context-handler.ts";

// Cross-session recall tools for the Pi adapter: thin helper-subprocess
// bindings, mirroring packages/opencode-v2/src/tool.ts (and the DeepSeek
// adapter). All sqlite and session-store access lives in the
// `vcc-brain-helper` CLI; the tools only validate input, invoke
// `recall-cross query|recall`, and return stdout. Pi results require one
// `vcc-brain-helper recall-cross index` run on this machine first.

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
        // Cross-session excerpts are other sessions' data surfacing here as
        // new exposure: scrubbed at the helper and again here so the
        // model-bound reply never depends on one layer holding.
        const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
          () => DEFAULT_REDACT_POLICY,
        );
        return {
          content: [{ type: "text", text: scrubToolContent(helperReply(result), redactPolicy) }],
          details: null,
        };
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
      + "Secret values are masked in the restored turns. "
      + "Use vcc-brain-recall (not this tool) for the current conversation.",
    parameters: Type.Object({
      sessionId: Type.String(),
      seq: Type.Optional(Type.String()),
      fromSeq: Type.Optional(Type.String()),
      toSeq: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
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
      // Scope parity with the query tool above: the helper resolves the
      // redaction policy from the stated project, not its inherited cwd.
      const invocation = [
        "recall-cross",
        "recall",
        input.sessionId.trim(),
        "--project-dir",
        projectOf(ctx),
      ];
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
        // Scrubbed like every other tool output: full-session pulls
        // enter turns, and turns leave the machine.
        const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
          () => DEFAULT_REDACT_POLICY,
        );
        return {
          content: [{ type: "text", text: scrubToolContent(helperReply(result), redactPolicy) }],
          details: null,
        };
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
