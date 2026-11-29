// Session-namespaced deterministic task anchor: orientation state that
// survives compaction without trusting the summarizer. The anchor is a
// typed KV record (one slot per session), written by the pre-compaction
// hook and read back by an id-checked rule on resume. The summary's
// verbatim `<task-anchor>` header is an accelerator only; this file is
// the mechanism.
//
// Storage delegates to the shared session slot (`session-slot.ts`):
// one JSON file per session under the adapter state directory
// (`context-anchor/<sessionID>.json`). A torn or unparseable file reads
// as absent, never as state.

import { isRecord, isStringArray, success, type Result } from "../utils.ts";
import {
  slotClear,
  slotGet,
  slotSet,
  type SlotClearError,
  type SlotReadError,
  type SlotWriteError,
} from "./session-slot.ts";

export const ANCHOR_VERSION = 1;

export type AnchorChecklist = {
  readonly done: readonly string[];
  readonly current: string | null;
  readonly next: readonly string[];
};

export type AnchorRecord = {
  readonly version: number;
  readonly session_id: string;
  readonly task_id: string;
  readonly written_at: string;
  readonly plan_paths: readonly string[];
  readonly checklist: AnchorChecklist;
  readonly working_tree: readonly string[] | null;
  readonly mid_through: string | null;
};

export type AnchorWriteError = SlotWriteError;

export type AnchorReadError = SlotReadError;

export type AnchorClearError = SlotClearError;

export const ANCHOR_SLOT = "context-anchor";

function isAnchorRecord(value: unknown): value is AnchorRecord {
  if (!isRecord(value)) {
    return false;
  }
  const checklist = value.checklist;
  const workingTree = value.working_tree;
  const midThrough = value.mid_through;
  if (!isRecord(checklist)) {
    return false;
  }
  const done = checklist.done;
  const next = checklist.next;
  const current = checklist.current;
  return (
    value.version === ANCHOR_VERSION
    && typeof value.session_id === "string"
    && typeof value.task_id === "string"
    && typeof value.written_at === "string"
    && isStringArray(value.plan_paths)
    && isStringArray(done)
    && isStringArray(next)
    && (current === null || typeof current === "string")
    && (workingTree === null || isStringArray(workingTree))
    && (midThrough === null || typeof midThrough === "string")
  );
}

// Unconditional overwrite: the anchor always describes the most recent
// compaction, never merges. Best-effort like the rest: a failed write is
// a receipt warning upstream, never fatal.
export async function anchorSet(
  stateDirectory: string,
  record: AnchorRecord,
): Promise<Result<null, AnchorWriteError>> {
  return slotSet(stateDirectory, ANCHOR_SLOT, record.session_id, record);
}

// The session_id match is the entire staleness policy: a same-session hit
// returns the record, anything else (mismatch, missing file, torn JSON,
// version drift) returns null and the caller behaves as if no anchor
// exists. Null is not an error; it is today's behavior.
export async function anchorGet(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<AnchorRecord | null, AnchorReadError>> {
  const stored = await slotGet(stateDirectory, ANCHOR_SLOT, sessionID, isAnchorRecord);
  if (!stored.ok) {
    return stored;
  }
  if (stored.value !== null && stored.value.session_id !== sessionID) {
    return success(null);
  }
  return stored;
}

// Completion-clear: a valid-looking anchor for finished work is the single
// poison vector, so the task-completion path removes the slot. Missing
// file is success (idempotent); I/O failure surfaces for one upstream warn.
export async function anchorClear(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<null, AnchorClearError>> {
  return slotClear(stateDirectory, ANCHOR_SLOT, sessionID);
}

// Line-protocol hygiene: staged strings flow from agent/model output, so
// embedded newlines could forge `plan:`/`current:` lines or markdown in the
// resumed prompt. Flatten at render time; the record keeps the original.
function sanitizeAnchorLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

// Render-only view for the shaping prompt's verbatim `<task-anchor>`
// header. The header accelerates orientation when the summarizer obeys;
// the record above is what resume actually trusts.
export function renderAnchorView(record: AnchorRecord): string {
  const lines = [
    "<task-anchor>",
    `task: ${sanitizeAnchorLine(record.task_id)}`,
    `written: ${sanitizeAnchorLine(record.written_at)}`,
  ];
  for (const plan of record.plan_paths) {
    lines.push(`plan: ${sanitizeAnchorLine(plan)}`);
  }
  for (const done of record.checklist.done) {
    lines.push(`done: ${sanitizeAnchorLine(done)}`);
  }
  if (record.checklist.current !== null) {
    lines.push(`current: ${sanitizeAnchorLine(record.checklist.current)}`);
  }
  for (const next of record.checklist.next) {
    lines.push(`next: ${sanitizeAnchorLine(next)}`);
  }
  if (record.working_tree !== null) {
    for (const entry of record.working_tree) {
      lines.push(`tree: ${sanitizeAnchorLine(entry)}`);
    }
  }
  if (record.mid_through !== null) {
    lines.push(`mid-through: ${sanitizeAnchorLine(record.mid_through)}`);
  }
  lines.push("</task-anchor>");
  return lines.join("\n");
}

// Resume section for the preamble: the single renderer every adapter uses
// to surface the anchor at session resume (one source of truth with the
// shaping view above; different surface, same record).
export function renderAnchorResumeSection(record: AnchorRecord): string {
  const lines = [
    "",
    "## Task Anchor",
    "",
    "A compaction cut through live task state. Re-read these plan files before acting:",
  ];
  for (const plan of record.plan_paths) {
    lines.push(`- ${sanitizeAnchorLine(plan)}`);
  }
  if (record.checklist.current !== null) {
    lines.push(`Current: ${sanitizeAnchorLine(record.checklist.current)}.`);
  }
  return lines.join("\n");
}
