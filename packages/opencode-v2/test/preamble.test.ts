import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

import { evictPreambleCache, loadPreamble } from "../src/preamble.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })),
  );
});

test("returns an immutable preamble for each session", async () => {
  const projectDirectory = await temporaryDirectory("vcc-brain-v2-project-");
  const homeDirectory = await temporaryDirectory("vcc-brain-v2-home-");
  const privateRoot = join(projectDirectory, ".vcc-brain");
  await mkdir(privateRoot);
  await writeFile(join(privateRoot, "vcc-brain.md"), "original instructions");

  const cache = new Map<string, ReturnType<typeof loadPreamble>>();
  const first = await loadPreamble({
    sessionID: "session-one",
    projectDirectory,
    homeDirectory,
    stateDirectory: projectDirectory,
    redactPolicy: DEFAULT_REDACT_POLICY,
    cache,
  });
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  expect(first.value.content).toContain("original instructions");

  await writeFile(join(privateRoot, "vcc-brain.md"), "changed instructions");
  const repeated = await loadPreamble({
    sessionID: "session-one",
    projectDirectory,
    homeDirectory,
    stateDirectory: projectDirectory,
    redactPolicy: DEFAULT_REDACT_POLICY,
    cache,
  });
  expect(repeated).toEqual(first);

  const other = await loadPreamble({
    sessionID: "session-two",
    projectDirectory,
    homeDirectory,
    stateDirectory: projectDirectory,
    redactPolicy: DEFAULT_REDACT_POLICY,
    cache,
  });
  expect(other.ok).toBe(true);
  if (other.ok) expect(other.value.content).toContain("changed instructions");
});

test("appends the task anchor resume section when a record exists", async () => {
  const projectDirectory = await temporaryDirectory("vcc-brain-v2-project-");
  const homeDirectory = await temporaryDirectory("vcc-brain-v2-home-");
  const stateDirectory = await temporaryDirectory("vcc-brain-v2-state-");
  const privateRoot = join(projectDirectory, ".vcc-brain");
  await mkdir(privateRoot);
  await writeFile(join(privateRoot, "vcc-brain.md"), "original instructions");
  const { anchorSet, ANCHOR_VERSION } = await import("@jwitmann/vcc-brain-core/context/anchor");
  const written = await anchorSet(stateDirectory, {
    version: ANCHOR_VERSION,
    session_id: "session-anchored",
    task_id: "docs/plans/29-pi-adapter.md",
    written_at: "2026-11-29T20:00:00.000Z",
    plan_paths: ["docs/plans/29-pi-adapter.md"],
    checklist: { done: [], current: "slice 2", next: [] },
    working_tree: null,
    mid_through: null,
  });
  expect(written.ok).toBe(true);

  const cache = new Map<string, ReturnType<typeof loadPreamble>>();
  const rendered = await loadPreamble({
    sessionID: "session-anchored",
    projectDirectory,
    homeDirectory,
    stateDirectory,
    redactPolicy: DEFAULT_REDACT_POLICY,
    cache,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) return;
  expect(rendered.value.content).toContain("## Task Anchor");
  expect(rendered.value.content).toContain("docs/plans/29-pi-adapter.md");
  expect(rendered.value.content).toContain("Current: slice 2.");
});

test("renders unchanged when no anchor record exists", async () => {
  const projectDirectory = await temporaryDirectory("vcc-brain-v2-project-");
  const homeDirectory = await temporaryDirectory("vcc-brain-v2-home-");
  const stateDirectory = await temporaryDirectory("vcc-brain-v2-state-");
  const privateRoot = join(projectDirectory, ".vcc-brain");
  await mkdir(privateRoot);
  await writeFile(join(privateRoot, "vcc-brain.md"), "original instructions");

  const cache = new Map<string, ReturnType<typeof loadPreamble>>();
  const rendered = await loadPreamble({
    sessionID: "session-plain",
    projectDirectory,
    homeDirectory,
    stateDirectory,
    redactPolicy: DEFAULT_REDACT_POLICY,
    cache,
  });
  expect(rendered.ok).toBe(true);
  if (!rendered.ok) return;
  expect(rendered.value.content).not.toContain("## Task Anchor");
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(path);
  return path;
}

test("a policy flip re-renders instead of serving the cached preamble", async () => {
  const projectDirectory = await temporaryDirectory("vcc-brain-v2-project-");
  const homeDirectory = await temporaryDirectory("vcc-brain-v2-home-");
  const privateRoot = join(projectDirectory, ".vcc-brain");
  await mkdir(privateRoot);
  await writeFile(join(privateRoot, "catalog.md"), 'deploy AWS_KEY="AKIAIOSFODNN7EXAMPLE"');

  const cache = new Map<string, ReturnType<typeof loadPreamble>>();
  const options = {
    sessionID: "session-flip",
    projectDirectory,
    homeDirectory,
    stateDirectory: projectDirectory,
    cache,
  };
  // Disabled first: the cached render carries verbatim text. A policy flip
  // must not keep serving it — the cache key carries the policy hash.
  const disabled = await loadPreamble({
    ...options,
    redactPolicy: { enabled: false, preset: "llm", allows: [] },
  });
  expect(disabled.ok && disabled.value.content).toContain("AKIAIOSFODNN7EXAMPLE");

  const enabled = await loadPreamble({ ...options, redactPolicy: DEFAULT_REDACT_POLICY });
  expect(enabled.ok).toBe(true);
  if (!enabled.ok) return;
  expect(enabled.value.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(enabled.value.content).toContain("deploy");

  // The stale entry is gone: both renders coexist only through their keys,
  // and eviction drops every versioned entry for the session.
  expect(cache.size).toBe(2);
  evictPreambleCache(cache, "session-flip");
  expect(cache.size).toBe(0);
});
