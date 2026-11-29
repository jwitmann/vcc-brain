import { expect, test } from "vitest";

import { buildCompactionPrompt } from "./compaction.ts";

test("compaction prompt references Brain paths without inlining content", () => {
  const prompt = buildCompactionPrompt({
    brainPaths: ["~/.operator/user", ".operator", ".operator-shared"],
    recoveryRule: null,
    anchorView: null,
  });

  expect(prompt).toContain("~/.operator/user");
  expect(prompt).toContain(".operator-shared");
  expect(prompt).toContain("vcc-brain-read_omitted");
  expect(prompt).toContain("Compaction is lossy; the Brain is not.");
});

test("compaction prompt accepts an adapter-specific recovery rule", () => {
  const prompt = buildCompactionPrompt({
    brainPaths: [".operator"],
    recoveryRule: "Recover via the bespoke-widget tool.",
    anchorView: null,
  });
  expect(prompt).toContain("Recover via the bespoke-widget tool.");
  expect(prompt).not.toContain("vcc-brain-read_omitted");
});

test("compaction prompt preserves omission notices verbatim", () => {
  const prompt = buildCompactionPrompt({
    brainPaths: [".operator"],
    recoveryRule: null,
    anchorView: null,
  });
  expect(prompt).toContain("Keep every omission notice verbatim");
});

test("compaction prompt without an anchor carries no anchor text", () => {
  const prompt = buildCompactionPrompt({
    brainPaths: [".operator"],
    recoveryRule: null,
    anchorView: null,
  });
  expect(prompt).not.toContain("task-anchor");
});

test("compaction prompt reproduces the anchor view verbatim", () => {
  const view = "<task-anchor>\ntask: docs/plans/29-pi-adapter.md\n</task-anchor>";
  const prompt = buildCompactionPrompt({
    brainPaths: [".operator"],
    recoveryRule: null,
    anchorView: view,
  });
  expect(prompt).toContain(view);
  expect(prompt).toContain("Reproduce");
});
