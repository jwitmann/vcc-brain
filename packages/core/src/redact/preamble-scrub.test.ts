import { expect, test } from "vitest";

import type { MemorySnapshot } from "../memory/load.ts";
import { renderPreamble } from "../preamble.ts";
import { failure, success } from "../utils.ts";

const ROOTS = {
  shared: ".vcc-brain-shared",
  private: ".vcc-brain",
  user: "~/.vcc-brain/user",
  legacyIgnored: { private: false, shared: false, user: false },
} as const;

function memoryWithCatalog(catalog: string): MemorySnapshot {
  return {
    shared: success({ exists: true, brainInstructions: null, catalog, indexes: [] }),
    user: success({ exists: false, brainInstructions: null, catalog: null, observations: null }),
    private: success({ exists: false, brainInstructions: null, catalog: null, indexes: [] }),
  };
}

test("scrubs secrets from rendered memory but preserves XML structure", () => {
  const rendered = renderPreamble(
    memoryWithCatalog(`line one\nAWS_KEY="AKIAIOSFODNN7EXAMPLE"\nline three`),
    ROOTS,
  );
  expect(rendered.loaded).toBe(true);
  expect(rendered.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(rendered.content).toContain("<partition-catalog>");
  expect(rendered.content).toContain("<file-content path=");
  expect(rendered.content).toContain("line one");
  expect(rendered.content).toContain("line three");
});

test("allows bypass exact values in the preamble render", () => {
  const catalog = `fixture AWS_KEY="AKIAIOSFODNN7EXAMPLE"`;
  const bypassed = renderPreamble(memoryWithCatalog(catalog), ROOTS, {
    allows: ["AKIAIOSFODNN7EXAMPLE"],
  });
  expect(bypassed.content).toContain("AKIAIOSFODNN7EXAMPLE");
  const masked = renderPreamble(memoryWithCatalog(catalog), ROOTS);
  expect(masked.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
});

test("disabled policy renders byte-identical to unscrubbed content", () => {
  const catalog = `AWS_KEY="AKIAIOSFODNN7EXAMPLE"`;
  const disabled = renderPreamble(memoryWithCatalog(catalog), ROOTS, { enabled: false });
  expect(disabled.content).toContain("AKIAIOSFODNN7EXAMPLE");
  expect(disabled.loaded).toBe(true);
});

test("default render masks by default (enabled without explicit policy)", () => {
  const rendered = renderPreamble(
    memoryWithCatalog(`db "postgres://user:password123@localhost:5432/mydb"`),
    ROOTS,
  );
  expect(rendered.content).not.toContain("password123");
  expect(rendered.content).toContain("localhost");
});

test("a content scrub failure names redaction, not an uninitialized Brain", () => {
  // Memory loads fine and the detector throws: the refusal must not send
  // the operator to project-init for a problem project-init cannot fix.
  const rendered = renderPreamble(memoryWithCatalog(`AWS_KEY="AKIAIOSFODNN7EXAMPLE"`), ROOTS, {
    preset: "toString" as "llm",
  });
  expect(rendered.loaded).toBe(false);
  expect(rendered.content).toContain("redaction failed");
  expect(rendered.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(rendered.content).not.toContain("project-init");
});

test("a scrub failure on the diagnostic serves a fixed refusal, never raw text", () => {
  const failed: MemorySnapshot = {
    shared: failure({ path: ".vcc-brain-shared", cause: "boom" }),
    user: failure({ path: "~/.vcc-brain/user", cause: "boom" }),
    private: failure({ path: ".vcc-brain", cause: "boom" }),
  };
  const rendered = renderPreamble(failed, ROOTS, { preset: "toString" as "llm" });
  expect(rendered.loaded).toBe(false);
  expect(rendered.content).not.toContain("boom");
  expect(rendered.content).toContain("redaction failed");
});
