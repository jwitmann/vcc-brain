import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  DEFAULT_RETENTION,
  pruneOmissions,
  readOmission,
  storeOmissions,
} from "@jwitmann/vcc-brain-core/context/store";

import { parsePiContextManagementBlock, type PiContextManagementConfig } from "./context-config.ts";
import {
  classifyPiSnapshotStore,
  formatPiRecallReply,
  formatPiSearchReply,
  InvalidSearchPatternError,
  readPiSnapshot,
  recallFromPiSnapshot,
  rememberPiSnapshot,
  resolvePiRecallSelections,
  searchPiSnapshot,
} from "./recall-snapshot.ts";
import { buildPiTrimNotices, planPiTrim, type PiTrimMessage } from "./context-trim.ts";
import {
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  piSessionDir,
  piSessionID,
  runPiSessionSerialized,
  type PiSessionRuntime,
} from "./session-runtime.ts";

// Pi context-management wiring: trim-on-context plus the read_omitted
// recovery tool. Mirrors packages/opencode-v2/src/context.ts, adapted to
// Pi seams:
//
// - Config lives in the Pi settings file (`~/.pi/agent/settings.json`,
//   `"vcc-brain": { "contextManagement": ... }`); absent file or absent
//   block means the disabled default. A present block with wrong-typed
//   values fails loud (notify + skip trim), never silently falls back.
// - The omission store root is `<sessionDir>/vcc-brain/omitted` with the
//   session ID from `sessionManager.getSessionId()` — Pi hands extensions
//   a per-session directory, so no global state directory is needed.
// - Trim runs on the context-event messages before the preamble is
//   prepended; the handler returns the replacement messages. Host-persisted
//   requests stay byte-intact: only toolResult *outputs* are replaced,
//   never inputs (2026-11-30 rule).
// - Receipts land next to the store (`<sessionDir>/vcc-brain/receipts`)
//   for the same audit trail opencode-v2 keeps.

const SETTINGS_FILE = join(".pi", "agent", "settings.json");

// Single settings-file reader for the `vcc-brain` object. Both the
// context-management loader below and the brain-config loader share it so
// one `context` event never reads and parses the file twice through
// independent fail-loud paths. Absent file or absent object means
// undefined (callers fall back to defaults); unparseable JSON throws.
export async function readPiVccBrainBlock(home: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(join(home, SETTINGS_FILE), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new Error(
      `VCC Brain: Pi settings file is not valid JSON (${SETTINGS_FILE}): ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || !("vcc-brain" in parsed)) {
    return undefined;
  }
  return (parsed as { readonly "vcc-brain"?: unknown })["vcc-brain"];
}

export async function loadPiContextConfig(
  home: string = homedir(),
): Promise<PiContextManagementConfig> {
  const block = await readPiVccBrainBlock(home);
  const management =
    typeof block === "object" && block !== null && "contextManagement" in block
      ? (block as { readonly contextManagement?: unknown }).contextManagement
      : undefined;
  const result = parsePiContextManagementBlock(management);
  if (!result.ok) {
    throw new Error(`VCC Brain: ${result.error.message}`);
  }
  return result.value;
}

export function piStateRoots(sessionDir: string): {
  readonly omittedRoot: string;
  readonly receiptRoot: string;
  readonly snapshotRoot: string;
} {
  const base = join(sessionDir, "vcc-brain");
  return {
    omittedRoot: join(base, "omitted"),
    receiptRoot: join(base, "receipts"),
    snapshotRoot: join(base, "context-snapshot"),
  };
}

// Applies one trim pass over mutable Pi messages. Returns how many payloads
// were newly omitted and roughly how many tokens left context. Messages the
// store rejects keep their original content.
export async function trimPiMessages(
  messages: ToolResultMessage[],
  keepRecentTurns: number,
  omittedRoot: string,
  sessionID: string,
): Promise<{ omissionCount: number; removedTokens: number }> {
  const { requests } = planPiTrim(messages as readonly PiTrimMessage[], keepRecentTurns);
  if (requests.length === 0) {
    return { omissionCount: 0, removedTokens: 0 };
  }
  const stored = await storeOmissions(omittedRoot, sessionID, requests);
  const ids = stored.ok ? stored.value.ids : new Map<string, string>();
  const fresh = stored.ok ? stored.value.stored : new Set<string>();
  if (stored.ok && stored.value.ids.size > DEFAULT_RETENTION.maxPayloads) {
    await pruneOmissions(
      omittedRoot,
      sessionID,
      { maxAgeMs: null, maxPayloads: DEFAULT_RETENTION.maxPayloads, maxBytes: null },
      Date.now(),
    );
  }
  const { replacements } = buildPiTrimNotices(requests, ids);
  const byIndex = new Map(replacements.map(replacement => [replacement.messageIndex, replacement]));
  for (const [index, replacement] of byIndex) {
    const message = messages[index];
    if (message === undefined) continue;
    message.content = [{ type: "text", text: replacement.notice }];
  }
  let omissionCount = 0;
  let removedTokens = 0;
  for (const request of requests) {
    if (fresh.has(request.key)) {
      omissionCount += 1;
      removedTokens += request.tokens;
    }
  }
  return { omissionCount, removedTokens };
}

export function registerPiContextManagement(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "vcc-brain-read_omitted",
    label: "VCC Brain Read Omitted",
    description:
      "Restore a trimmed tool-result payload from this session's omission store by content ID. "
      + "The omission notices left in context name the content ID to pass here.",
    parameters: Type.Object({ contentID: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const contentID = (params as { readonly contentID?: unknown }).contentID;
      if (typeof contentID !== "string" || contentID.length === 0) {
        return {
          content: [{ type: "text", text: "contentID must be a non-empty string." }],
          details: null,
        };
      }
      let sessionID: string;
      let sessionDir: string;
      try {
        sessionID = ctx.sessionManager.getSessionId();
        sessionDir = ctx.sessionManager.getSessionDir();
      } catch {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      const { omittedRoot } = piStateRoots(sessionDir);
      const result = await readOmission(omittedRoot, sessionID, contentID);
      if (!result.ok || result.value === null) {
        const reason = !result.ok
          ? result.error.cause instanceof Error
            ? result.error.cause.message
            : "unknown error"
          : "payload is empty";
        return {
          content: [
            {
              type: "text",
              text: `Could not read omitted payload ${contentID}: ${reason}`,
            },
          ],
          details: null,
        };
      }
      return { content: [{ type: "text", text: result.value }], details: null };
    },
  });

  pi.registerTool({
    name: "vcc-brain-recall",
    label: "VCC Brain Recall",
    description:
      "Restore the exact original content of this session's history from the per-session snapshot. "
      + 'Takes a reference type and id: type "seq" with a seq selection like "3-7"; '
      + 'type "result" with a tool-result seq like "3"; type "checkpoint" with an '
      + 'ordinal like "1" (1 = oldest). Only works after the first snapshot write in this session.',
    parameters: Type.Object({ type: Type.String(), id: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const input = params as { readonly type?: unknown; readonly id?: unknown };
      if (input.type !== "seq" && input.type !== "result" && input.type !== "checkpoint") {
        return {
          content: [
            {
              type: "text",
              text: "Missing or invalid input: type must be one of seq, result, checkpoint.",
            },
          ],
          details: null,
        };
      }
      if (typeof input.id !== "string" || input.id.trim() === "") {
        return { content: [{ type: "text", text: "Missing required input: id." }], details: null };
      }
      let snapshotRoot: string;
      let sessionID: string;
      try {
        sessionID = ctx.sessionManager.getSessionId();
        snapshotRoot = piStateRoots(ctx.sessionManager.getSessionDir()).snapshotRoot;
      } catch {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      const classified = classifyPiSnapshotStore(await readPiSnapshot(snapshotRoot, sessionID));
      if (classified.status === "failed") {
        return {
          content: [{ type: "text", text: "Could not read snapshot for this session." }],
          details: null,
        };
      }
      if (classified.status === "empty") {
        return {
          content: [
            {
              type: "text",
              text: "No snapshot yet for this session. Recall is available after the first context event.",
            },
          ],
          details: null,
        };
      }
      const resolved = resolvePiRecallSelections(classified.messages, input.type, input.id);
      if (resolved.errors.length > 0 || resolved.selections.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: resolved.errors.length > 0 ? resolved.errors.join("; ") : "Nothing to recall.",
            },
          ],
          details: null,
        };
      }
      const recalled = recallFromPiSnapshot(classified.messages, resolved.selections);
      return {
        content: [{ type: "text", text: formatPiRecallReply(input.type, input.id, recalled) }],
        details: null,
      };
    },
  });

  pi.registerTool({
    name: "vcc-brain-search",
    label: "VCC Brain Search",
    description:
      "Search this session's history by keyword or regex. "
      + "Returns matching events with (seq N) pointers; use vcc-brain-recall to "
      + "restore any hit's full original content. Only works after the first snapshot write in this session.",
    parameters: Type.Object({ pattern: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const input = params as { readonly pattern?: unknown };
      if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
        return {
          content: [{ type: "text", text: "Missing required input: pattern." }],
          details: null,
        };
      }
      let snapshotRoot: string;
      let sessionID: string;
      try {
        sessionID = ctx.sessionManager.getSessionId();
        snapshotRoot = piStateRoots(ctx.sessionManager.getSessionDir()).snapshotRoot;
      } catch {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      const classified = classifyPiSnapshotStore(await readPiSnapshot(snapshotRoot, sessionID));
      if (classified.status === "failed") {
        return {
          content: [{ type: "text", text: "Could not read snapshot for this session." }],
          details: null,
        };
      }
      if (classified.status === "empty") {
        return {
          content: [
            {
              type: "text",
              text: "No snapshot yet for this session. Search is available after the first context event.",
            },
          ],
          details: null,
        };
      }
      try {
        const found = searchPiSnapshot(classified.messages, input.pattern);
        return {
          content: [{ type: "text", text: formatPiSearchReply(input.pattern, found) }],
          details: null,
        };
      } catch (error) {
        if (error instanceof InvalidSearchPatternError) {
          return {
            content: [{ type: "text", text: `Invalid search pattern: ${error.source}.` }],
            details: null,
          };
        }
        throw error;
      }
    },
  });
}

// Runs one trim pass over the outgoing context messages when context
// management is enabled in the Pi settings file. Called from the single
// "context" handler in index.ts so preamble prepending and trim share one
// return path (Pi chains same-event handlers; two "context" handlers would
// risk one replacement clobbering the other).
export async function maybeTrimPiContext(
  messages: ToolResultMessage[],
  context: ExtensionContext,
  runtime: PiSessionRuntime,
): Promise<void> {
  let config: PiContextManagementConfig;
  try {
    config = await loadPiContextConfig();
  } catch (cause) {
    notifyConfigError(context, cause);
    return;
  }
  if (!config.enabled) {
    return;
  }
  const sessionID = piSessionID(context);
  if (sessionID === null) {
    return;
  }
  const sessionDir = piSessionDir(context);
  if (sessionDir === null) {
    return;
  }
  const { omittedRoot, receiptRoot, snapshotRoot } = piStateRoots(sessionDir);
  if (!isPiBrainAvailable(runtime, sessionID)) {
    await ensurePiBrainRefusal(runtime, receiptRoot, sessionID);
    return;
  }
  // Snapshot and trim writes serialize per session: concurrent `context`
  // events share one snapshot temp path and one omission ID allocator, so
  // unserialized writers can clobber each other's files or allocate the
  // same content ID twice.
  await runPiSessionSerialized(runtime, sessionID, async () => {
    // Snapshot first, on the untrimmed messages: recall restores full
    // original content, so the snapshot must predate omission notices.
    // Growth-guarded and best-effort; a failed write leaves the previous
    // snapshot in place and the next turn retries.
    const remembered = await rememberPiSnapshot(
      snapshotRoot,
      sessionID,
      messages as readonly unknown[],
      new Date().toISOString(),
      runtime.snapshotSeen.get(sessionID) ?? null,
    );
    if (remembered.seen !== null) runtime.snapshotSeen.set(sessionID, remembered.seen);
    const { omissionCount, removedTokens } = await trimPiMessages(
      messages,
      config.keepRecentTurns,
      omittedRoot,
      sessionID,
    );
    if (omissionCount > 0) {
      await appendReceipt(receiptRoot, sessionID, {
        kind: "trim",
        trigger: "ratio",
        at: new Date().toISOString(),
        tokens: removedTokens,
        removed: removedTokens,
        omissions: omissionCount,
      });
    }
  });
}

function notifyConfigError(context: ExtensionContext, cause: unknown): void {
  if (!context.hasUI) return;
  const detail = cause instanceof Error ? cause.message : String(cause);
  context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Config Error"));
  context.ui.notify(`${detail} Context management is off for this request.`, "error");
}
