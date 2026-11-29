import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import {
  FAILURE_BACKOFF_SLOT,
  FAILURE_BACKOFF_VERSION,
  failureBackoffClear,
  failureBackoffGet,
  failureBackoffSet,
  type FailureBackoffRecord,
} from "./failure-backoff.ts";

let stateDirectory: string;

function sampleRecord(sessionID: string): FailureBackoffRecord {
  return {
    version: FAILURE_BACKOFF_VERSION,
    session_id: sessionID,
    at: 1700000000000,
    estimate: 100000,
  };
}

beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), "backoff-test-"));
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

test("backoff set-to-get round-trip returns the record", async () => {
  const written = await failureBackoffSet(stateDirectory, sampleRecord("ses-backoff-1"));
  expect(written.ok).toBe(true);

  const read = await failureBackoffGet(stateDirectory, "ses-backoff-1");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toEqual(sampleRecord("ses-backoff-1"));
});

test("backoff get on a session mismatch returns null", async () => {
  await failureBackoffSet(stateDirectory, sampleRecord("ses-a"));
  await writeFile(
    join(stateDirectory, FAILURE_BACKOFF_SLOT, "ses-b.json"),
    JSON.stringify({ ...sampleRecord("ses-a"), session_id: "ses-a" }),
    "utf8",
  );

  const read = await failureBackoffGet(stateDirectory, "ses-b");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("backoff get on version drift returns null, never stale state", async () => {
  await mkdir(join(stateDirectory, FAILURE_BACKOFF_SLOT), { recursive: true });
  await writeFile(
    join(stateDirectory, FAILURE_BACKOFF_SLOT, "ses-old.json"),
    JSON.stringify({ ...sampleRecord("ses-old"), version: FAILURE_BACKOFF_VERSION - 1 }),
    "utf8",
  );

  const read = await failureBackoffGet(stateDirectory, "ses-old");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("backoff clear removes the record and is idempotent", async () => {
  await failureBackoffSet(stateDirectory, sampleRecord("ses-clear"));
  expect((await failureBackoffClear(stateDirectory, "ses-clear")).ok).toBe(true);
  expect((await failureBackoffClear(stateDirectory, "ses-clear")).ok).toBe(true);

  const read = await failureBackoffGet(stateDirectory, "ses-clear");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});
