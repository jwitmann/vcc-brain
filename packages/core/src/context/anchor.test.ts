import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import {
  ANCHOR_VERSION,
  anchorClear,
  anchorGet,
  anchorSet,
  renderAnchorView,
  type AnchorRecord,
} from "./anchor.ts";

let stateDirectory: string;

function sampleRecord(sessionID: string): AnchorRecord {
  return {
    version: ANCHOR_VERSION,
    session_id: sessionID,
    task_id: "docs/plans/29-pi-adapter.md",
    written_at: "2026-11-29T20:00:00.000Z",
    plan_paths: ["docs/plans/29-pi-adapter.md"],
    checklist: { done: ["slice 1"], current: "slice 2", next: ["slice 3"] },
    working_tree: [" M src/adapters/pi/index.ts"],
    mid_through: "mid-way through slice 2 refactor",
  };
}

beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), "anchor-test-"));
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

test("anchor set-to-get round-trip returns the record", async () => {
  const record = sampleRecord("ses-anchor-1");
  const written = await anchorSet(stateDirectory, record);
  expect(written.ok).toBe(true);

  const read = await anchorGet(stateDirectory, "ses-anchor-1");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toEqual(record);
});

test("anchor get on a missing slot returns null, not an error", async () => {
  const read = await anchorGet(stateDirectory, "ses-never-written");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("anchor get on a torn file returns null, never partial state", async () => {
  const record = sampleRecord("ses-torn");
  await anchorSet(stateDirectory, record);
  await writeFile(join(stateDirectory, "context-anchor", "ses-torn.json"), "{truncated", "utf8");

  const read = await anchorGet(stateDirectory, "ses-torn");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("anchor get on a version-drifted file returns null", async () => {
  const record = { ...sampleRecord("ses-drift"), version: ANCHOR_VERSION + 99 };
  await anchorSet(stateDirectory, record as AnchorRecord);

  const read = await anchorGet(stateDirectory, "ses-drift");
  expect(read.ok).toBe(true);
  expect(read.ok && read.value).toBeNull();
});

test("anchor rejects unsafe session ids without touching disk", async () => {
  const written = await anchorSet(stateDirectory, sampleRecord("../escape"));
  expect(written.ok).toBe(false);

  const read = await anchorGet(stateDirectory, "../escape");
  expect(read.ok).toBe(false);
});

test("anchor clear removes the slot and is idempotent", async () => {
  await anchorSet(stateDirectory, sampleRecord("ses-clear"));
  const cleared = await anchorClear(stateDirectory, "ses-clear");
  expect(cleared.ok).toBe(true);

  const read = await anchorGet(stateDirectory, "ses-clear");
  expect(read.ok && read.value).toBeNull();

  const clearedAgain = await anchorClear(stateDirectory, "ses-clear");
  expect(clearedAgain.ok).toBe(true);
});

test("anchor view renders the verbatim header block", async () => {
  const view = renderAnchorView(sampleRecord("ses-view"));
  expect(view).toContain("<task-anchor>");
  expect(view).toContain("task: docs/plans/29-pi-adapter.md");
  expect(view).toContain("plan: docs/plans/29-pi-adapter.md");
  expect(view).toContain("done: slice 1");
  expect(view).toContain("current: slice 2");
  expect(view).toContain("next: slice 3");
  expect(view).toContain("tree:  M src/adapters/pi/index.ts");
  expect(view).toContain("mid-through: mid-way through slice 2 refactor");
  expect(view).toContain("</task-anchor>");
});

test("anchor view omits null fields without empty lines", async () => {
  const view = renderAnchorView({
    ...sampleRecord("ses-minimal"),
    checklist: { done: [], current: null, next: [] },
    working_tree: null,
    mid_through: null,
  });
  expect(view).not.toContain("current:");
  expect(view).not.toContain("tree:");
  expect(view).not.toContain("mid-through:");
  expect(view.split("\n").every(line => line.length > 0)).toBe(true);
});
