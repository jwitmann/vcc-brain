import { join } from "node:path";
import { anchorClear } from "@jwitmann/vcc-brain-core/context/anchor";
import {
  missingOmissionMessage,
  prunedOmissionMessage,
} from "@jwitmann/vcc-brain-core/context/notices";
import {
  hasOmissionMapping,
  pruneOmissions,
  type RetentionPolicy,
  readOmission,
} from "@jwitmann/vcc-brain-core/context/store";
import { runHelperBinary } from "@jwitmann/vcc-brain-core/helper-binary";
import { scrubToolContent } from "@jwitmann/vcc-brain-core/redact";
import type { RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";
import { isRecord, isStringArray } from "@jwitmann/vcc-brain-core/utils";
import type { Context } from "@opencode/plugin/promise/plugin";
import { stageAnchor } from "./anchor.ts";
import type { ContextRuntime } from "./runtime.ts";

export type ReadOmittedDeps = {
  // ~/.vcc-brain/state (legacy ~/.operator/state also checked); the adapter computes it from the user home.
  readonly stateDirectory: string;
  // Resolved redaction policy (opencode.json merged with the project file).
  // Every model-bound reply scrubs through it; disabled means verbatim.
  readonly redactPolicy: RedactPolicy;
};

const OMISSION_ID_PATTERN = /^omitted-\d+$/;

// Session-scoped tools owned by context management, split by stand-down
// behavior. Brain never registers same-session checkpoint recall/search tools
// on OpenCode: per-session checkpoint recall belongs to `opencode-vcc-compaction`
// (or to `vcc-brain-read_omitted` for Brain-trimmed omission handles). A deferred
// stand-down (external compaction engine loaded after our setup) removes
// `SHAPING_TOOL_NAMES` again; trim support stays because trimming keeps running
// with the engine present. Cross-session tools also stay: they read host history
// through the helper, independent of engine.
export const TRIM_TOOL_NAMES: readonly string[] = ["vcc-brain-read_omitted", "vcc-brain-prune"];
export const SHAPING_TOOL_NAMES: readonly string[] = ["vcc-brain-anchor"];
export const CONTEXT_MANAGEMENT_TOOL_NAMES: readonly string[] = [
  ...TRIM_TOOL_NAMES,
  ...SHAPING_TOOL_NAMES,
];

function isOmissionID(contentID: string): boolean {
  return OMISSION_ID_PATTERN.test(contentID);
}

// Registers vcc-brain-read_omitted: recovers a trimmed payload from the
// omission store by content ID. The omission notices left in context name
// these IDs; without this tool they would be dead references. Registered
// under a flat hyphenated name: OpenCode's namespace() declaration is
// description-only (the effective name comes from options.namespace, which
// we never set), so a bare name is what the model has always called —
// prefixing it makes the four tools collision-proof and identical on every
// host (colons break OpenAI-protocol gateways, so `vcc-brain:` never
// existed as a callable name).
export async function registerReadOmittedTool(
  context: Context,
  deps: ReadOmittedDeps,
): Promise<void> {
  await context.tool.transform(editor => {
    editor.add({
      name: "vcc-brain-read_omitted",
      // Directly callable: without codemode:false the tool lives only in
      // the execute sandbox (tools.*), never as a native function call.
      options: { codemode: false },
      description:
        "Read original tool output content omitted by VCC Brain trimming. "
        + "This reads previously executed tool I/O; contents should be expected "
        + "to be stale. Secret values are masked in the returned content. Only use it when stale content is strictly required and similar "
        + "information cannot be obtained via new tool calls.",
      input: {
        type: "object",
        properties: {
          contentID: {
            type: "string",
            description: "Omitted content ID. E.g.: omitted-001.",
          },
        },
        required: ["contentID"],
      },
      execute: async (input, toolContext) => {
        if (typeof input !== "object" || input === null || !("contentID" in input)) {
          return { content: "Missing required input: contentID." };
        }
        const contentID = (input as { contentID: unknown }).contentID;
        if (typeof contentID !== "string") {
          return { content: "Missing required input: contentID." };
        }
        if (!isOmissionID(contentID)) {
          return { content: `Invalid content ID: ${contentID}.` };
        }

        const stored = await readOmission(
          join(deps.stateDirectory, "omitted"),
          toolContext.sessionID,
          contentID,
        );
        if (!stored.ok) {
          return { content: `Could not read omitted content for Content ID: ${contentID}.` };
        }
        let text = stored.value;
        if (text === null) {
          const mapping = await hasOmissionMapping(
            join(deps.stateDirectory, "omitted"),
            toolContext.sessionID,
            contentID,
          );
          text =
            mapping.ok && mapping.value
              ? prunedOmissionMessage(contentID)
              : missingOmissionMessage(contentID);
        }
        // Scrubbed, not verbatim: tool results enter turns, and turns
        // leave the machine. No vcc-brain tool output ever places a
        // secret into a turn; secrets are retrievable outside our tools.
        return {
          content: scrubToolContent(text, deps.redactPolicy),
        };
      },
    });
  });
}

// Registers vcc-brain-prune: enforces the retention policy on the current
// session's omission store (age, count, and byte caps from
// DEFAULT_RETENTION unless overridden). Payloads omitted from context stay
// recoverable through vcc-brain-read_omitted only while retained; receipts
// keep their content IDs regardless, and pruning never touches receipts.
// Flat hyphenated name, same as the other tools (see above).
export type PruneToolDeps = ReadOmittedDeps & {
  readonly retentionPolicy: RetentionPolicy;
};

export async function registerPruneTool(context: Context, deps: PruneToolDeps): Promise<void> {
  await context.tool.transform(editor => {
    editor.add({
      name: "vcc-brain-prune",
      // Directly callable (see above).
      options: { codemode: false },
      description:
        "Prune the current session's omitted tool output store "
        + "by age, count, and size. Recover pruned payloads first if they are "
        + "still needed: pruning deletes the files vcc-brain-read_omitted serves. "
        + "Omitted limits default to the configured contextManagement omission retention policy. "
        + "After pruning, read_omitted reports pruned handles.",
      input: {
        type: "object",
        properties: {
          maxAgeDays: {
            type: "number",
            description:
              "Drop payloads older than this many days (0 drops all unprotected payloads). Omit to use configured omissionRetentionDays.",
          },
          maxPayloads: {
            type: "number",
            description:
              "Keep at most this many live payloads, newest first. Omit to use configured omissionMaxPayloads.",
          },
          maxBytes: {
            type: "number",
            description:
              "Keep at most this many live payload bytes, newest first. Omit to use configured omissionMaxBytes.",
          },
        },
      },
      execute: async (input, toolContext) => {
        const policy = asPrunePolicy(input, deps.retentionPolicy);
        const pruned = await pruneOmissions(
          join(deps.stateDirectory, "omitted"),
          toolContext.sessionID,
          policy,
          Date.now(),
          null,
        );
        if (!pruned.ok) {
          return { content: "Could not prune omitted content for this session." };
        }
        return {
          content:
            `Pruned ${pruned.value.removed.length} payload(s), `
            + `freed ${pruned.value.freedBytes} byte(s), `
            + `${pruned.value.remaining} remaining.`,
        };
      },
    });
  });
}

const DAY_MS = 86_400_000;

function asPrunePolicy(input: unknown, defaults: RetentionPolicy): RetentionPolicy {
  const record =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const days = resolveNonNegative(
    record,
    "maxAgeDays",
    defaults.maxAgeMs === null ? null : defaults.maxAgeMs / DAY_MS,
  );
  return {
    maxAgeMs: days === null ? null : days * DAY_MS,
    maxPayloads: resolveNonNegative(record, "maxPayloads", defaults.maxPayloads),
    maxBytes: resolveNonNegative(record, "maxBytes", defaults.maxBytes),
  };
}

function resolveNonNegative(
  record: Record<string, unknown>,
  key: string,
  fallback: number | null,
): number | null {
  if (!(key in record)) {
    return fallback;
  }
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export type SearchSessionsDeps = {
  // Setup-time project directory (one setup per project directory):
  // passed as `--project` so scope ordering matches this project.
  readonly projectDirectory: string;
  // Resolved redaction policy; helper output enters turns, so it scrubs
  // here as well as at the helper source.
  readonly redactPolicy: RedactPolicy;
};

// Cross-session recall shells to `vcc-brain-helper` (core `helper-binary`:
// argv array, no shell). All sqlite lives in the helper CLI process.

// Registers vcc-brain-search-sessions: keyword search over OTHER sessions
// (cross-session recall), scoped to this project plus mutual peers. Backed
// by a helper-subprocess query call: the same tool-time binding deviation
// the DSH adapter uses, keeping sqlite and session-store access out of the
// plugin bundle. OpenCode results require one
// `vcc-brain-helper recall-cross index` run on this machine first.
export async function registerSearchSessionsTool(
  context: Context,
  deps: SearchSessionsDeps,
): Promise<void> {
  await context.tool.transform(editor => {
    editor.add({
      name: "vcc-brain-search-sessions",
      options: { codemode: false },
      description:
        "Search OTHER sessions (cross-session recall) for keywords, scoped to this project plus mutual peers. "
        + "Returns matching turns with stored session ids (like opencode:ses_..., dsh:<uuid>, or pi:<id>); "
        + "call vcc-brain-recall-session to restore a session's full turns. "
        + "For Brain-trimmed payloads in this session use vcc-brain-read_omitted (not this tool); checkpoint recall belongs to opencode-vcc-compaction (vcc_recall/vcc_search) when installed. "
        + "OpenCode results require one `vcc-brain-helper recall-cross index` run on this machine first.",
      input: {
        type: "object",
        properties: {
          keywords: {
            type: "string",
            description: "Space-separated keywords to search past sessions for.",
          },
          harness: {
            type: "string",
            description: "Limit results to one harness.",
            enum: ["dsh", "opencode", "pi", "all"],
          },
        },
        required: ["keywords"],
      },
      execute: async (input, toolContext) => {
        if (
          !isRecord(input)
          || typeof input.keywords !== "string"
          || input.keywords.trim() === ""
        ) {
          return { content: "Missing required input: keywords." };
        }
        const words = input.keywords.trim().split(/\s+/);
        if (words.some(word => word.startsWith("-"))) {
          return { content: "Invalid input: keywords must not start with '-'." };
        }
        const invocation = [
          "recall-cross",
          "query",
          "--project",
          deps.projectDirectory,
          "--project-dir",
          deps.projectDirectory,
        ];
        if (input.harness !== undefined && input.harness !== "") {
          if (
            input.harness !== "dsh"
            && input.harness !== "opencode"
            && input.harness !== "pi"
            && input.harness !== "all"
          ) {
            return { content: "Invalid input: harness must be one of dsh, opencode, pi, all." };
          }
          invocation.push("--harness", input.harness as string);
        }
        invocation.push(...words);
        try {
          const result = await runHelperBinary(invocation, { signal: toolContext.signal });
          // Helper scrubs cross-session excerpts at the source (other
          // sessions' data surfacing here is new exposure); scrub again
          // here so the model-bound reply never depends on one layer.
          return { content: scrubToolContent(result.output, deps.redactPolicy) };
        } catch {
          return { content: "Could not run the recall index. Is vcc-brain-helper installed?" };
        }
      },
    });
  });
}

// Registers vcc-brain-recall-session: restore the full turns of one indexed
// past session by stored id, optionally a single turn by seq. Same
// helper-subprocess backing as the search companion above.
export async function registerRecallSessionTool(
  context: Context,
  deps: SearchSessionsDeps,
): Promise<void> {
  await context.tool.transform(editor => {
    editor.add({
      name: "vcc-brain-recall-session",
      options: { codemode: false },
      description:
        "Restore the full turns of one indexed past session by its stored session id "
        + "(like opencode:ses_..., dsh:<uuid>, or pi:<id>), optionally a single turn by sequence number. "
        + "Secret values are masked in the restored turns. "
        + "For Brain-trimmed payloads in this session use vcc-brain-read_omitted (not this tool).",
      input: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "Stored session id, like opencode:ses_..., dsh:<uuid>, or pi:<id>.",
          },
          seq: {
            type: "string",
            description: "Optional single turn sequence number to restore.",
          },
        },
        required: ["sessionId"],
      },
      execute: async (input, toolContext) => {
        if (
          !isRecord(input)
          || typeof input.sessionId !== "string"
          || input.sessionId.trim() === ""
        ) {
          return { content: "Missing required input: sessionId." };
        }
        if (input.sessionId.trim().startsWith("-")) {
          return { content: "Invalid input: sessionId must not start with '-'." };
        }
        let sequence: string | null = null;
        if (input.seq !== undefined && input.seq !== null && String(input.seq) !== "") {
          if (!/^\d+$/.test(String(input.seq).trim())) {
            return { content: "Invalid input: seq must be a non-negative integer." };
          }
          sequence = String(input.seq).trim();
        }
        const invocation = [
          "recall-cross",
          "recall",
          input.sessionId.trim(),
          // Scope parity with the query tool above: the helper resolves the
          // redaction policy from the stated project, not its inherited cwd.
          "--project-dir",
          deps.projectDirectory,
        ];
        if (sequence !== null) {
          invocation.push("--seq", sequence);
        }
        try {
          const result = await runHelperBinary(invocation, { signal: toolContext.signal });
          // Scrubbed like every other tool output: full-session pulls
          // enter turns, and turns leave the machine. Helper already
          // scrubs query excerpts at the source; the adapter re-scrubs
          // so the model-bound reply never depends on one layer.
          return { content: scrubToolContent(result.output, deps.redactPolicy) };
        } catch {
          return { content: "Could not run the recall index. Is vcc-brain-helper installed?" };
        }
      },
    });
  });
}

// Registers vcc-brain-anchor: the producer side of the deterministic task
// anchor. The agent stages orientation state (plan paths, checklist,
// working tree, mid-through note) when starting or progressing a task; the
// compaction hook consumes it once into the on-disk record, and the
// preamble surfaces it at resume. The clear action removes the record on
// task completion (a valid-looking anchor for finished work is poison).
// Flat hyphenated name, same as the other tools (see above).
export async function registerAnchorTool(
  context: Context,
  deps: ReadOmittedDeps & { readonly runtime: ContextRuntime },
): Promise<void> {
  await context.tool.transform(editor => {
    editor.add({
      name: "vcc-brain-anchor",
      options: { codemode: false },
      description:
        "Stage or clear the session task anchor: orientation state that survives "
        + "compaction deterministically. Action stage records plan paths and checklist "
        + "position for the next compaction; action clear removes the record on task completion.",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: 'Either "stage" or "clear".',
          },
          task_id: {
            type: "string",
            description: "Task identifier, e.g. a plan path (stage only).",
          },
          plan_paths: {
            type: "array",
            items: { type: "string" },
            description: "Plan files to re-read at resume (stage only).",
          },
          done: {
            type: "array",
            items: { type: "string" },
            description: "Completed checklist entries (stage only).",
          },
          current: {
            type: "string",
            description: "Current checklist entry, or null (stage only).",
          },
          next: {
            type: "array",
            items: { type: "string" },
            description: "Upcoming checklist entries (stage only).",
          },
          working_tree: {
            type: "array",
            items: { type: "string" },
            description: "Working-tree sketch lines, or null (stage only).",
          },
          mid_through: {
            type: "string",
            description: "One-line mid-through note, or null (stage only).",
          },
        },
        required: ["action"],
      },
      execute: async (input, toolContext) => {
        if (!isRecord(input) || (input.action !== "stage" && input.action !== "clear")) {
          return { content: 'Missing or invalid input: action must be "stage" or "clear".' };
        }
        if (input.action === "clear") {
          const cleared = await anchorClear(deps.stateDirectory, toolContext.sessionID);
          if (!cleared.ok) {
            return { content: "Could not clear the task anchor for this session." };
          }
          return { content: "Task anchor cleared." };
        }
        if (typeof input.task_id !== "string" || input.task_id.trim() === "") {
          return { content: "Missing required input: task_id." };
        }
        if (!isStringArray(input.plan_paths)) {
          return { content: "Missing required input: plan_paths must be an array of strings." };
        }
        const doneRaw: unknown = input.done === undefined ? [] : input.done;
        const nextRaw: unknown = input.next === undefined ? [] : input.next;
        if (!isStringArray(doneRaw) || !isStringArray(nextRaw)) {
          return { content: "Invalid input: done and next must be arrays of strings." };
        }
        const done: readonly string[] = doneRaw;
        const next: readonly string[] = nextRaw;
        const currentRaw: unknown =
          input.current === undefined || input.current === null ? null : input.current;
        if (currentRaw !== null && typeof currentRaw !== "string") {
          return { content: "Invalid input: current must be a string or null." };
        }
        const current: string | null = currentRaw;
        const workingTreeRaw: unknown =
          input.working_tree === undefined || input.working_tree === null
            ? null
            : input.working_tree;
        if (workingTreeRaw !== null && !isStringArray(workingTreeRaw)) {
          return { content: "Invalid input: working_tree must be an array of strings or null." };
        }
        const workingTree: readonly string[] | null = workingTreeRaw;
        const midThroughRaw: unknown =
          input.mid_through === undefined || input.mid_through === null ? null : input.mid_through;
        if (midThroughRaw !== null && typeof midThroughRaw !== "string") {
          return { content: "Invalid input: mid_through must be a string or null." };
        }
        const midThrough: string | null = midThroughRaw;
        stageAnchor(deps.runtime, toolContext.sessionID, {
          task_id: input.task_id,
          plan_paths: input.plan_paths,
          checklist: { done, current, next },
          working_tree: workingTree,
          mid_through: midThrough,
        });
        return { content: "Task anchor staged for the next compaction." };
      },
    });
  });
}
