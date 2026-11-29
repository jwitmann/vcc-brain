import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { consumeStagedAnchor, loadSessionAnchor, stageAnchor } from "../src/anchor.ts";
import { createContextRuntime, type PendingAnchor } from "../src/runtime.ts";

let stateDirectory: string;

beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), "adapter-anchor-test-"));
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

function stagedFields(): PendingAnchor {
  return {
    task_id: "docs/plans/29-pi-adapter.md",
    plan_paths: ["docs/plans/29-pi-adapter.md"],
    checklist: { done: ["slice 1"], current: "slice 2", next: ["slice 3"] },
    working_tree: [" M src/adapters/pi/index.ts"],
    mid_through: "mid-way through slice 2",
  };
}

const silentDeps: Pick<
  Parameters<typeof consumeStagedAnchor>[3],
  "reportReceiptFailure" | "isCurrent"
> = {
  reportReceiptFailure: () => {},
  isCurrent: () => true,
};

test("staged anchor is consumed once into the record with a verbatim view", async () => {
  const runtime = createContextRuntime();
  stageAnchor(runtime, "ses-1", stagedFields());

  const view = await consumeStagedAnchor(
    stateDirectory,
    runtime,
    "ses-1",
    silentDeps,
    "2026-11-29T20:00:00.000Z",
  );
  expect(view).not.toBeNull();
  expect(view).toContain("<task-anchor>");
  expect(view).toContain("task: docs/plans/29-pi-adapter.md");

  // Consumed exactly once: the second call finds nothing staged.
  const again = await consumeStagedAnchor(
    stateDirectory,
    runtime,
    "ses-1",
    silentDeps,
    "2026-11-29T20:00:00.000Z",
  );
  expect(again).toBeNull();

  // The record survives on disk for the resume read.
  const record = await loadSessionAnchor(stateDirectory, "ses-1");
  expect(record?.task_id).toBe("docs/plans/29-pi-adapter.md");
  expect(record?.checklist.current).toBe("slice 2");
});

test("compaction with nothing staged writes nothing and yields no view", async () => {
  const runtime = createContextRuntime();
  const view = await consumeStagedAnchor(
    stateDirectory,
    runtime,
    "ses-empty",
    silentDeps,
    "2026-11-29T20:00:00.000Z",
  );
  expect(view).toBeNull();

  const record = await loadSessionAnchor(stateDirectory, "ses-empty");
  expect(record).toBeNull();
});

test("a failed write retains the staged entry for the next compaction", async () => {
  const runtime = createContextRuntime();
  stageAnchor(runtime, "ses-retry", stagedFields());

  // A file where the state directory should be: mkdir fails, write fails.
  const badDirectory = join(stateDirectory, "not-a-directory");
  await writeFile(badDirectory, "blocking");
  const view = await consumeStagedAnchor(
    badDirectory,
    runtime,
    "ses-retry",
    silentDeps,
    "2026-11-29T20:00:00.000Z",
  );
  expect(view).toBeNull();

  // The entry survived: the next compaction with a good directory writes it.
  const retry = await consumeStagedAnchor(
    stateDirectory,
    runtime,
    "ses-retry",
    silentDeps,
    "2026-11-29T20:00:00.000Z",
  );
  expect(retry).toContain("<task-anchor>");
  const record = await loadSessionAnchor(stateDirectory, "ses-retry");
  expect(record?.task_id).toBe("docs/plans/29-pi-adapter.md");
});

test("resume read on an unknown session returns null", async () => {
  const record = await loadSessionAnchor(stateDirectory, "ses-never");
  expect(record).toBeNull();
});
