import { expect, test } from "vitest";

import { parseRedactBlock, redactConfigHash, resolveRedactPolicy } from "./policy.ts";
import { isScrubFailure, scrubCheckpointText, scrubGuidanceText, scrubText } from "./redact.ts";

function scrubbed(input: string, allows: readonly string[] = []) {
  const result = scrubText(input, { allows });
  if (isScrubFailure(result)) {
    throw new Error(`unexpected scrub failure: ${result.reason}`);
  }
  return result;
}

test("masks provider keys, tokens, private keys, and connection URIs", () => {
  for (const secret of [
    'AWS_KEY="AKIAIOSFODNN7EXAMPLE"',
    'apiKey = "sk-proj-1234567890abcdef"',
    `token ghp_${"a".repeat(36)}`,
    "Authorization: Bearer abcdef0123456789ABCDEF",
    "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    'dbUrl = "postgres://user:password123@localhost:5432/mydb"',
    'password="hunter2-hunter2-hunter2"',
  ]) {
    const result = scrubbed(secret);
    expect(result.masked).toBe(true);
    expect(result.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(result.text).not.toContain("password123");
    expect(result.text).not.toContain("BEGIN PRIVATE KEY");
  }
});

test("leaves keep-searchables byte-stable", () => {
  const plain =
    "User 550e8400-e29b-41d4-a716-446655440000 semver 1.2.3 path /home/jerome/.vcc-brain/user/vcc-brain.md EXAMPLE TEST";
  const result = scrubbed(plain);
  expect(result.masked).toBe(false);
  expect(result.text).toBe(plain);
});

test("keeps seq pointers and recall-excerpt headers stable", () => {
  const plain = "[seq 12: assistant]\nhello world\n\n[vcc-brain-recall-excerpt] something";
  const result = scrubbed(plain);
  expect(result.text).toContain("[seq 12: assistant]");
  expect(result.text).toContain("[vcc-brain-recall-excerpt]");
});

test("allows bypass exact values only", () => {
  const input = 'AWS_KEY="AKIAIOSFODNN7EXAMPLE"';
  const bypassed = scrubbed(input, ["AKIAIOSFODNN7EXAMPLE"]);
  expect(bypassed.text).toBe(input);
  const masked = scrubbed(input);
  expect(masked.masked).toBe(true);
});

test("disabled policy passes through", () => {
  const input = 'AWS_KEY="AKIAIOSFODNN7EXAMPLE"';
  const result = scrubText(input, { enabled: false });
  if (isScrubFailure(result)) {
    throw new Error("disabled policy must not fail");
  }
  expect(result.text).toBe(input);
  expect(result.masked).toBe(false);
});

test("bare copula with a value is masked under the llm preset", () => {
  const input = "my password is hunter2";
  const result = scrubbed(input);
  expect(result.masked).toBe(true);
  expect(result.text).not.toContain("hunter2");
});

test("policy resolution and config hash are stable", () => {
  expect(resolveRedactPolicy(null)).toEqual(resolveRedactPolicy(undefined));
  const a = redactConfigHash(resolveRedactPolicy({ allows: ["b", "a"] }));
  const b = redactConfigHash(resolveRedactPolicy({ allows: ["a", "b"] }));
  expect(a).toBe(b);
  const c = redactConfigHash(resolveRedactPolicy({ allows: ["a", "c"] }));
  expect(c).not.toBe(a);
  expect(a).toContain("flare-redact/");
});

test("scrubs 500KB and 2MB inputs within budget (blocker 6)", () => {
  const line = `turn text with AWS_KEY="AKIAIOSFODNN7EXAMPLE" and uuid 550e8400-e29b-41d4-a716-446655440000\n`;
  for (const [label, size] of [
    ["500KB", 500_000],
    ["2MB", 2_000_000],
  ] as const) {
    const input = line.repeat(Math.ceil(size / line.length)).slice(0, size);
    const start = performance.now();
    const result = scrubbed(input);
    const elapsed = performance.now() - start;
    expect(result.masked, label).toBe(true);
    expect(result.text, label).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(result.text, label).toContain("550e8400-e29b-41d4-a716-446655440000");
    // Generous CI-safe bound: catches pathological blowup (ReDoS,
    // per-turn recompile), not a strict perf SLA. Steady-state target
    // stays <10ms per preamble; measure, don't gate, below 5s here.
    expect(elapsed).toBeLessThan(5_000);
  }
});

test("restore-path budget: a 1MiB dirty payload stays single-pass", () => {
  // The tool boundary is synchronous and sits on multi-MB omission
  // payloads, so a second detector pass over the same bytes would double
  // the host's event-loop stall. Measured single-pass cost is roughly
  // 330ms/MiB on this machine; the bound catches a re-introduced second
  // pass (or detector blowup), not steady-state noise.
  const line = `payload AWS_KEY="AKIAIOSFODNN7EXAMPLE"\n`;
  const input = line.repeat(Math.ceil(1_048_576 / line.length)).slice(0, 1_048_576);
  const start = performance.now();
  const result = scrubbed(input);
  const elapsed = performance.now() - start;
  expect(result.masked).toBe(true);
  expect(result.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(elapsed).toBeLessThan(1_500);
});

test("parseRedactBlock inherits the base on absent block", () => {
  expect(parseRedactBlock(null)).toEqual({ ok: true, value: resolveRedactPolicy(null) });
  expect(parseRedactBlock(undefined)).toEqual({ ok: true, value: resolveRedactPolicy(null) });
});

test("parseRedactBlock merges present fields over the base", () => {
  const base = resolveRedactPolicy({ preset: "strict" });
  const result = parseRedactBlock({ enabled: false, allows: ["EXAMPLE"] }, base);
  expect(result).toEqual({
    ok: true,
    value: { enabled: false, preset: "strict", allows: ["EXAMPLE"] },
  });
});

test("parseRedactBlock rejects wrong-typed values and unknown presets", () => {
  expect(parseRedactBlock({ enabled: "yes" }).ok).toBe(false);
  expect(parseRedactBlock({ preset: "nope" }).ok).toBe(false);
  expect(parseRedactBlock({ preset: 3 }).ok).toBe(false);
  expect(parseRedactBlock({ allows: "x" }).ok).toBe(false);
  expect(parseRedactBlock({ allows: [1] }).ok).toBe(false);
  expect(parseRedactBlock([1]).ok).toBe(false);
});

test("parseRedactBlock rejects inherited properties as presets", () => {
  // `in` walks the prototype chain ("toString" in {} === true): only own
  // properties of the preset table validate. A smuggled preset would throw
  // in every scrub call (fail-closed DoS: all outputs become refusals).
  for (const preset of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
    expect(parseRedactBlock({ preset }).ok).toBe(false);
  }
  expect(parseRedactBlock({ preset: "llm" })).toEqual({
    ok: true,
    value: resolveRedactPolicy({ preset: "llm" }),
  });
});

test("an unknown preset fails closed at the scrub boundary", () => {
  // Belt and braces behind the validation fix: a preset that reaches the
  // detector anyway (cast, future caller) throws inside flare, surfaces as
  // ScrubFailure, and never releases raw text.
  const preset = "toString" as "llm";
  const textResult = scrubText('AWS_KEY="AKIAIOSFODNN7EXAMPLE"', { preset });
  expect(isScrubFailure(textResult)).toBe(true);
  const checkpointResult = scrubCheckpointText('AWS_KEY="AKIAIOSFODNN7EXAMPLE"', 12, { preset });
  expect(checkpointResult).toContain("(seq 12)");
  expect(checkpointResult).not.toContain("AKIAIOSFODNN7EXAMPLE");
});

test("scrubGuidanceText masks the fragment and drops it on failure", () => {
  expect(scrubGuidanceText("")).toBe("");
  const masked = scrubGuidanceText('brief: AWS_KEY="AKIAIOSFODNN7EXAMPLE"');
  expect(masked).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(masked).not.toBe("");
  // Detector failure drops the fragment (guidance-less turn), never raw text.
  expect(scrubGuidanceText("anything", { preset: "toString" as "llm" })).toBe("");
  // Disabled policy passes the fragment through: the adapter opted out.
  expect(scrubGuidanceText("plain brief", { enabled: false })).toBe("plain brief");
});

test("scrubCheckpointText masks the body and keeps the seq pointer", () => {
  const masked = scrubCheckpointText('AWS_KEY="AKIAIOSFODNN7EXAMPLE" (seq 7 -> result 9)', 7, null);
  expect(masked).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(masked).toContain("(seq 7 -> result 9)");
  expect(scrubCheckpointText("plain turn text", 7, null)).toBe("plain turn text");
  expect(scrubCheckpointText("plain turn text", 7, { enabled: false })).toBe("plain turn text");
});
