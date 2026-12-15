import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { Effect, type FileSystem, type Path, Layer } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

import { readProjectRedactPolicy } from "../src/commands/recall-cross/redact-policy.ts";

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "vcc-brain-redact-policy-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(services)));
}

function writeConfig(raw: string): void {
  mkdirSync(join(directory, ".vcc-brain"), { recursive: true });
  writeFileSync(join(directory, ".vcc-brain", "config.json"), raw);
}

test("null directory and missing file mean the default-on policy", async () => {
  await expect(run(readProjectRedactPolicy(null))).resolves.toEqual(DEFAULT_REDACT_POLICY);
  await expect(run(readProjectRedactPolicy(directory))).resolves.toEqual(DEFAULT_REDACT_POLICY);
});

test("reads the redact block", async () => {
  writeConfig(JSON.stringify({ redact: { enabled: false, allows: ["sk-test"] } }));
  await expect(run(readProjectRedactPolicy(directory))).resolves.toEqual({
    ...DEFAULT_REDACT_POLICY,
    enabled: false,
    allows: ["sk-test"],
  });
});

test("broken block and bad JSON fall back to the default policy", async () => {
  writeConfig(JSON.stringify({ redact: { preset: "nope" } }));
  await expect(run(readProjectRedactPolicy(directory))).resolves.toEqual(DEFAULT_REDACT_POLICY);
  writeConfig("{nope");
  await expect(run(readProjectRedactPolicy(directory))).resolves.toEqual(DEFAULT_REDACT_POLICY);
});
