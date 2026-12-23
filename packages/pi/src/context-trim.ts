import { outputOmissionNotice } from "@jwitmann/vcc-brain-core/context/notices";
import { countTextTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import {
  DEFAULT_OUTPUT_TRIM_LIMIT,
  exceedsTrimLimit,
  type OmissionRequest,
} from "@jwitmann/vcc-brain-core/context/trim";

export type PiTrimMessage = {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly timestamp?: number;
  readonly [key: string]: unknown;
};

export type PiTrimRequest = OmissionRequest & {
  readonly messageIndex: number;
};

export type PiTrimReplacement = {
  readonly messageIndex: number;
  readonly contentID: string;
  readonly notice: string;
};

function extractText(content: unknown): string | null {
  if (typeof content === "string") return content.length > 0 ? content : null;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "object" && part !== null && "type" in part) {
        const typed = part as { readonly type?: unknown; readonly text?: unknown };
        if (typed.type === "text" && typeof typed.text === "string" && typed.text.length > 0) {
          parts.push(typed.text);
        }
      }
    }
    if (parts.length > 0) return parts.join("\n");
    return null;
  }
  return null;
}

// Outputs-only Pi trim planner. Candidates are completed non-error
// toolResult messages with non-empty text, a toolCallId, text above the shared
// size floor (DEFAULT_OUTPUT_TRIM_LIMIT: 128 words / 1024 chars), and no
// pi-tuck clip notice/locator marker (never wrap a tuck-clipped excerpt in
// a `vcc-brain-read_omitted` notice). Tool-call inputs, user messages, and
// error results are never touched — same 2026-11-30 rule as the core planner.
//
// Deliberate Pi deviation (documented, not drift): Pi's AgentMessage shape
// (`toolResult` messages with TextContent) does not match core's
// RequestMessage part model, so this is a thin Pi-side collector using the
// shared size floor, omission-notice, token-counter, and OmissionRequest
// contracts rather than core's turn-aware planner. `keepRecentTurns` counts
// trailing eligible size-worthy tool-result messages in this collector.
//
// Two-phase like core's planTrimBatched: planPiTrim collects requests, the
// caller persists them with storeOmissions (which assigns content IDs), then
// buildPiTrimNotices maps resolved IDs to replacements. Payloads the store
// rejects keep their original content.
export function planPiTrim(
  messages: readonly PiTrimMessage[],
  keepRecentTurns: number,
): {
  readonly requests: readonly PiTrimRequest[];
} {
  const candidateIndexes: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role !== "toolResult") continue;
    if (message.isError === true) continue;
    if (typeof message.toolCallId !== "string" || message.toolCallId.length === 0) continue;
    const text = extractText(message.content);
    if (text === null) continue;
    // Verified `pi-tuck` `clip.js` clipText forms: both available and
    // source-only clip notices start with `[pi-tuck:`, and locator calls are
    // emitted as `tuck_recall {json}` — match those exact markers rather than
    // bare word `tuck_recall` so code mentioning it is still trimmable.
    if (text.includes("[pi-tuck:") || text.includes("tuck_recall {")) continue;
    if (!exceedsTrimLimit(text, DEFAULT_OUTPUT_TRIM_LIMIT)) continue;
    candidateIndexes.push(index);
  }
  // Apply keep tail after filtering so tiny/locator outputs never consume the
  // protected trailing window.
  const keep = Number.isFinite(keepRecentTurns) ? Math.max(0, Math.floor(keepRecentTurns)) : 0;
  const eligible = candidateIndexes.slice(0, Math.max(0, candidateIndexes.length - keep));
  const requests: PiTrimRequest[] = [];
  for (const messageIndex of eligible) {
    const message = messages[messageIndex];
    if (message === undefined) continue;
    const text = extractText(message.content);
    if (text === null) continue;
    requests.push({
      // Position-independent key: message indices shift on host cuts or
      // prepends, toolCallId does not, so re-trim never re-mints IDs.
      key: `pi:${String(message.toolCallId)}:output`,
      content: text,
      tokens: countTextTokens(text),
      messageIndex,
    });
  }
  return { requests };
}

export function buildPiTrimNotices(
  requests: readonly PiTrimRequest[],
  ids: ReadonlyMap<string, string>,
): {
  readonly replacements: readonly PiTrimReplacement[];
} {
  const replacements: PiTrimReplacement[] = [];
  for (const request of requests) {
    const contentID = ids.get(request.key);
    if (contentID === undefined) continue;
    replacements.push({
      messageIndex: request.messageIndex,
      contentID,
      notice: outputOmissionNotice("Output omitted.", request.content.length, contentID),
    });
  }
  return { replacements };
}
