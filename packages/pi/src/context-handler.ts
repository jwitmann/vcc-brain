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

import {
  DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
  parsePiContextManagementBlock,
  type PiContextManagementConfig,
} from "./context-config.ts";
import { buildPiTrimNotices, planPiTrim, type PiTrimMessage } from "./context-trim.ts";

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

export async function loadPiContextConfig(
  home: string = homedir(),
): Promise<PiContextManagementConfig> {
  let raw: string;
  try {
    raw = await readFile(join(home, SETTINGS_FILE), "utf8");
  } catch {
    return DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new Error(
      `VCC Brain: Pi settings file is not valid JSON (${SETTINGS_FILE}): ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const block =
    typeof parsed === "object" && parsed !== null && "vcc-brain" in parsed
      ? (parsed as { readonly "vcc-brain"?: unknown })["vcc-brain"]
      : undefined;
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

export function piStateRoots(sessionDir: string): { omittedRoot: string; receiptRoot: string } {
  const base = join(sessionDir, "vcc-brain");
  return { omittedRoot: join(base, "omitted"), receiptRoot: join(base, "receipts") };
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
}

// Runs one trim pass over the outgoing context messages when context
// management is enabled in the Pi settings file. Called from the single
// "context" handler in index.ts so preamble prepending and trim share one
// return path (Pi chains same-event handlers; two "context" handlers would
// risk one replacement clobbering the other).
export async function maybeTrimPiContext(
  messages: ToolResultMessage[],
  context: ExtensionContext,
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
  let sessionID: string;
  let sessionDir: string;
  try {
    sessionID = context.sessionManager.getSessionId();
    sessionDir = context.sessionManager.getSessionDir();
  } catch {
    return;
  }
  const { omittedRoot, receiptRoot } = piStateRoots(sessionDir);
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
}

function notifyConfigError(context: ExtensionContext, cause: unknown): void {
  if (!context.hasUI) return;
  const detail = cause instanceof Error ? cause.message : String(cause);
  context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Config Error"));
  context.ui.notify(`${detail} Context management is off for this request.`, "error");
}
