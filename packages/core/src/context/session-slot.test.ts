import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { isRecord } from "../utils.ts";
import { slotClear, slotGet, slotSet } from "./session-slot.ts";

let stateDirectory: string;

beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), "slot-test-"));
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

const isObject = (value: unknown): value is Record<string, unknown> => isRecord(value);

test("slot set-to-get round-trip returns the value", async () => {
  const written = await slotSet(stateDirectory, "slot-a", "ses-1", { n: 1 });
  expect(written.ok).toBe(true);

  const read = await slotGet(stateDirectory, "slot-a", "ses-1", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toEqual({ n: 1 });
});

test("slots are namespaced: same session, different slot names do not collide", async () => {
  await slotSet(stateDirectory, "slot-a", "ses-1", { n: 1 });
  const read = await slotGet(stateDirectory, "slot-b", "ses-1", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("slot get on a missing file returns null, not an error", async () => {
  const read = await slotGet(stateDirectory, "slot-a", "ses-never-written", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("slot get on a torn file returns null, never partial state", async () => {
  await slotSet(stateDirectory, "slot-a", "ses-torn", { n: 1 });
  await writeFile(join(stateDirectory, "slot-a", "ses-torn.json"), "{truncated", "utf8");

  const read = await slotGet(stateDirectory, "slot-a", "ses-torn", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("slot get on a guard mismatch returns null", async () => {
  await slotSet(stateDirectory, "slot-a", "ses-wrong", "a plain string");
  const read = await slotGet(stateDirectory, "slot-a", "ses-wrong", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("slot set with an unsafe session id fails without writing", async () => {
  const written = await slotSet(stateDirectory, "slot-a", "../escape", { n: 1 });
  expect(written.ok).toBe(false);
});

test("slot clear removes the record and is idempotent", async () => {
  await slotSet(stateDirectory, "slot-a", "ses-clear", { n: 1 });
  const first = await slotClear(stateDirectory, "slot-a", "ses-clear");
  expect(first.ok).toBe(true);
  const second = await slotClear(stateDirectory, "slot-a", "ses-clear");
  expect(second.ok).toBe(true);

  const read = await slotGet(stateDirectory, "slot-a", "ses-clear", isObject);
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});
