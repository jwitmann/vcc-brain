// Persisted compaction-failure backoff: the in-memory suppression in the
// adapter dies with the process, so a restart during the cooldown would
// re-request compaction and add a second driver to the host's retry loop
// — the exact storm the backoff exists to prevent. The record is a second
// session-slot KV entry (see session-slot.ts): written on the failed event,
// cleared when a compaction attempt runs or succeeds, hydrated into the
// session on first touch. The cooldown math stays in the adapter; this file
// only owns the disk shape.

import { isRecord, success, type Result } from "../utils.ts";
import {
  slotClear,
  slotGet,
  slotSet,
  type SlotClearError,
  type SlotReadError,
  type SlotWriteError,
} from "./session-slot.ts";

export const FAILURE_BACKOFF_VERSION = 1;

export const FAILURE_BACKOFF_SLOT = "context-failure-backoff";

export type FailureBackoffRecord = {
  readonly version: number;
  readonly session_id: string;
  // Epoch millis of the host-reported failure; the adapter compares it
  // against its cooldown, so a clock jump only stretches or shrinks one
  // suppression window, never corrupts state.
  readonly at: number;
  readonly estimate: number;
};

export type FailureBackoffWriteError = SlotWriteError;
export type FailureBackoffReadError = SlotReadError;
export type FailureBackoffClearError = SlotClearError;

function isFailureBackoffRecord(value: unknown): value is FailureBackoffRecord {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.version === FAILURE_BACKOFF_VERSION
    && typeof value.session_id === "string"
    && typeof value.at === "number"
    && typeof value.estimate === "number"
  );
}

export async function failureBackoffSet(
  stateDirectory: string,
  record: FailureBackoffRecord,
): Promise<Result<null, FailureBackoffWriteError>> {
  return slotSet(stateDirectory, FAILURE_BACKOFF_SLOT, record.session_id, record);
}

// Same-session hit returns the record; anything else (mismatch, missing,
// torn, version drift) returns null and the caller behaves unsuppressed.
export async function failureBackoffGet(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<FailureBackoffRecord | null, FailureBackoffReadError>> {
  const stored = await slotGet(
    stateDirectory,
    FAILURE_BACKOFF_SLOT,
    sessionID,
    isFailureBackoffRecord,
  );
  if (!stored.ok) {
    return stored;
  }
  if (stored.value !== null && stored.value.session_id !== sessionID) {
    return success(null);
  }
  return stored;
}

export async function failureBackoffClear(
  stateDirectory: string,
  sessionID: string,
): Promise<Result<null, FailureBackoffClearError>> {
  return slotClear(stateDirectory, FAILURE_BACKOFF_SLOT, sessionID);
}
