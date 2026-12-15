import { expect, test } from "vitest";

import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

import { parseRedactBlock, parseRedactConfig } from "../src/redact-config.ts";

test("absent options yield the defaults, enabled", () => {
  const result = parseRedactConfig(undefined);
  expect(result).toEqual({ ok: true, value: DEFAULT_REDACT_POLICY });
  expect(result.ok && result.value.enabled).toBe(true);
});

test("parses a full block", () => {
  const result = parseRedactConfig({
    "vcc-brain": {
      redact: { enabled: false, preset: "strict", allows: ["EXAMPLE-KEY"] },
    },
  });

  expect(result.ok && result.value).toEqual({
    enabled: false,
    preset: "strict",
    allows: ["EXAMPLE-KEY"],
  });
});

test("partial blocks inherit the base", () => {
  const result = parseRedactConfig({
    "vcc-brain": { redact: { allows: ["sk-test-fixture"] } },
  });

  expect(result.ok && result.value).toEqual({
    ...DEFAULT_REDACT_POLICY,
    allows: ["sk-test-fixture"],
  });
});

test("reads the legacy operator key", () => {
  const result = parseRedactConfig({ operator: { redact: { enabled: false } } });

  expect(result.ok && result.value).toEqual({ ...DEFAULT_REDACT_POLICY, enabled: false });
});

test("rejects wrong-typed values instead of falling back", () => {
  expect(parseRedactConfig({ "vcc-brain": { redact: { enabled: "yes" } } }).ok).toBe(false);
  expect(parseRedactConfig({ "vcc-brain": { redact: { preset: "nope" } } }).ok).toBe(false);
  expect(parseRedactConfig({ "vcc-brain": { redact: { allows: "x" } } }).ok).toBe(false);
  expect(parseRedactConfig({ "vcc-brain": { redact: [1] } }).ok).toBe(false);
});

test("project block merges over the base with the bare path", () => {
  const result = parseRedactBlock(
    { enabled: false },
    { ...DEFAULT_REDACT_POLICY, preset: "strict" },
  );

  expect(result.ok && result.value).toEqual({
    enabled: false,
    preset: "strict",
    allows: [],
  });
});
