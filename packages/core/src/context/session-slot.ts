// Shared session-namespaced file-KV mechanics: one JSON slot per session
// under the adapter state directory, extracted from the task anchor so a
// second single-record state does not copy the atomic-write dance. Storage
// follows the receipt/snapshot precedent: filesystem persistence, atomic
// write-temp-then-rename, no `console` output anywhere (failures resolve
// through Result, never warn). A torn or unparseable file reads as absent,
// never as state; the caller's type guard is the only schema.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { failure, getErrorMessage, success, type Result } from "../utils.ts";
import { isSafePathSegment } from "./store.ts";

export type SlotWriteError =
  | { readonly kind: "unsafe-session-id"; readonly sessionID: string }
  | { readonly kind: "write-failed"; readonly reason: string };

export type SlotReadError = { readonly kind: "unsafe-session-id"; readonly sessionID: string };

export type SlotClearError =
  | { readonly kind: "unsafe-session-id"; readonly sessionID: string }
  | { readonly kind: "clear-failed"; readonly reason: string };

function slotPath(stateDirectory: string, slot: string, sessionID: string): string {
  return join(stateDirectory, slot, `${sessionID}.json`);
}

// Unconditional overwrite: a slot always describes the most recent write,
// never merges. Best-effort like the rest: a failed write is a receipt
// warning upstream, never fatal.
export async function slotSet(
  stateDirectory: string,
  slot: string,
  sessionID: string,
  value: unknown,
): Promise<Result<null, SlotWriteError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ kind: "unsafe-session-id", sessionID });
  }
  try {
    await mkdir(join(stateDirectory, slot), { recursive: true });
    const target = slotPath(stateDirectory, slot, sessionID);
    const staging = `${target}.${process.pid}.tmp`;
    await writeFile(staging, JSON.stringify(value), "utf8");
    await rename(staging, target);
    return success(null);
  } catch (error) {
    return failure({ kind: "write-failed", reason: getErrorMessage(error) });
  }
}

// The caller's guard is the entire schema: a hit that fails it (torn JSON,
// version drift, wrong shape) returns null and the caller behaves as if no
// record exists. Null is not an error; it is today's behavior.
export async function slotGet<T>(
  stateDirectory: string,
  slot: string,
  sessionID: string,
  guard: (value: unknown) => value is T,
): Promise<Result<T | null, SlotReadError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ kind: "unsafe-session-id", sessionID });
  }
  let raw: string;
  try {
    raw = await readFile(slotPath(stateDirectory, slot, sessionID), "utf8");
  } catch {
    return success(null);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return success(null);
  }
  if (!guard(parsed)) {
    return success(null);
  }
  return success(parsed);
}

// Missing file is success (idempotent); I/O failure surfaces for one
// upstream warn.
export async function slotClear(
  stateDirectory: string,
  slot: string,
  sessionID: string,
): Promise<Result<null, SlotClearError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ kind: "unsafe-session-id", sessionID });
  }
  try {
    await rm(slotPath(stateDirectory, slot, sessionID), { force: true });
    return success(null);
  } catch (error) {
    return failure({ kind: "clear-failed", reason: getErrorMessage(error) });
  }
}
