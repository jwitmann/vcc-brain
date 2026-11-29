// Session-namespaced deterministic task anchor: orientation state that
// survives compaction without trusting the summarizer. The anchor is a
// typed KV record (one slot per session), written by the pre-compaction
// hook and read back by an id-checked rule on resume. The summary's
// verbatim `<task-anchor>` header is an accelerator only; this file is
// the mechanism.
//
// Storage is a per-session JSON file under the adapter state directory
// (`context-anchor/<sessionID>.json`), following the receipt/snapshot
// precedent: filesystem persistence, atomic write-temp-then-rename, no
// `console` output anywhere (failures resolve through Result, never warn).
// A torn or unparseable file reads as absent, never as state.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isSafePathSegment } from "./store.ts";
import { failure, success, type Result } from "../utils.ts";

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

export type AnchorWriteError =
  | { readonly kind: "unsafe-session-id"; readonly sessionID: string }
  | { readonly kind: "write-failed"; readonly reason: string };

export type AnchorReadError = { readonly kind: "unsafe-session-id"; readonly sessionID: string };

export type AnchorClearError =
  | { readonly kind: "unsafe-session-id"; readonly sessionID: string }
  | { readonly kind: "clear-failed"; readonly reason: string };

function anchorPath(stateDirectory: string, sessionID: string): string {
  return join(stateDirectory, "context-anchor", `${sessionID}.json`);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

function isAnchorRecord(value: unknown): value is AnchorRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const checklist = record["checklist"];
  const workingTree = record["working_tree"];
  const midThrough = record["mid_through"];
  return (
    record["version"] === ANCHOR_VERSION
    && typeof record["session_id"] === "string"
    && typeof record["task_id"] === "string"
    && typeof record["written_at"] === "string"
    && isStringArray(record["plan_paths"])
    && typeof checklist === "object"
    && checklist !== null
    && isStringArray((checklist as Record<string, unknown>)["done"])
    && isStringArray((checklist as Record<string, unknown>)["next"])
    && ((checklist as Record<string, unknown>)["current"] === null
      || typeof (checklist as Record<string, unknown>)["current"] === "string")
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
  if (!isSafePathSegment(record.session_id)) {
    return failure({ kind: "unsafe-session-id", sessionID: record.session_id });
  }
  const directory = join(stateDirectory, "context-anchor");
  try {
    await mkdir(directory, { recursive: true });
    const target = anchorPath(stateDirectory, record.session_id);
    const staging = `${target}.${process.pid}.tmp`;
    await writeFile(staging, JSON.stringify(record), "utf8");
    await rename(staging, target);
    return success(null);
  } catch (error) {
    return failure({
      kind: "write-failed",
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

// The session_id match is the entire staleness policy: a same-session hit
// returns the record, anything else (mismatch, missing file, torn JSON,
// version drift) returns null and the caller behaves as if no anchor
// exists. Null is not an error; it is today's behavior.
export async function anchorGet(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<AnchorRecord | null, AnchorReadError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ kind: "unsafe-session-id", sessionID });
  }
  let raw: string;
  try {
    raw = await readFile(anchorPath(stateDirectory, sessionID), "utf8");
  } catch {
    return success(null);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return success(null);
  }
  if (!isAnchorRecord(parsed)) {
    return success(null);
  }
  if (parsed.session_id !== sessionID) {
    return success(null);
  }
  return success(parsed);
}

// Completion-clear: a valid-looking anchor for finished work is the single
// poison vector, so the task-completion path removes the slot. Missing
// file is success (idempotent); I/O failure surfaces for one upstream warn.
export async function anchorClear(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<null, AnchorClearError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ kind: "unsafe-session-id", sessionID });
  }
  try {
    await rm(anchorPath(stateDirectory, sessionID), { force: true });
    return success(null);
  } catch (error) {
    return failure({
      kind: "clear-failed",
      reason: error instanceof Error ? error.message : String(error),
    });
  }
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
