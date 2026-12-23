import { describe, expect, test } from "vitest";

import {
  DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
  parsePiContextManagementBlock,
  type PiContextManagementConfig,
  toPiRetentionPolicy,
} from "../src/context-config.ts";

describe("omission retention config", () => {
  test("defaults to 30 days, 32 MiB, and 2,000 payloads from base", () => {
    expect(DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG.omissionRetentionDays).toBe(30);
    expect(DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG.omissionMaxBytes).toBe(32 * 1024 * 1024);
    expect(DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG.omissionMaxPayloads).toBe(2000);

    const parsed = parsePiContextManagementBlock({});
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(toPiRetentionPolicy(parsed.value)).toEqual({
      maxAgeMs: 30 * 86_400_000,
      maxBytes: 32 * 1024 * 1024,
      maxPayloads: 2000,
    });
  });

  test("accepts positive overrides and inherits custom base when absent", () => {
    const custom = parsePiContextManagementBlock({
      omissionRetentionDays: 14,
      omissionMaxBytes: 1024,
      omissionMaxPayloads: 50,
    });
    expect(custom.ok).toBe(true);
    if (!custom.ok) return;
    expect(toPiRetentionPolicy(custom.value)).toEqual({
      maxAgeMs: 14 * 86_400_000,
      maxBytes: 1024,
      maxPayloads: 50,
    });

    const inherited = parsePiContextManagementBlock({}, custom.value);
    expect(inherited.ok && inherited.value.omissionRetentionDays).toBe(14);
    expect(inherited.ok && inherited.value.omissionMaxBytes).toBe(1024);
  });

  test("accepts explicit null per dimension and maps to null RetentionPolicy fields", () => {
    const parsed = parsePiContextManagementBlock({
      omissionRetentionDays: null,
      omissionMaxBytes: null,
      omissionMaxPayloads: null,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(toPiRetentionPolicy(parsed.value)).toEqual({
      maxAgeMs: null,
      maxBytes: null,
      maxPayloads: null,
    });

    const restored = parsePiContextManagementBlock(
      { omissionRetentionDays: 7, omissionMaxPayloads: 10 },
      parsed.value,
    );
    expect(restored.ok && restored.value.omissionRetentionDays).toBe(7);
    expect(restored.ok && restored.value.omissionMaxPayloads).toBe(10);

    const backToNull = parsePiContextManagementBlock(
      { omissionRetentionDays: null },
      restored.ok ? restored.value : parsed.value,
    );
    expect(backToNull.ok && backToNull.value.omissionRetentionDays).toBeNull();

    const undefBase: PiContextManagementConfig = {
      ...DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
      omissionRetentionDays: null,
    };
    const undefInput = { omissionRetentionDays: undefined };
    const undefResult = parsePiContextManagementBlock(undefInput, undefBase);
    expect(undefResult.ok && undefResult.value.omissionRetentionDays).toBeNull();
  });

  test("rejects 0, negatives, NaN, strings, and non-integer count or byte caps with specific messages", () => {
    for (const [key, bad] of [
      ["omissionRetentionDays", 0],
      ["omissionRetentionDays", -1],
      ["omissionRetentionDays", "30"],
      ["omissionRetentionDays", Number.NaN],
      ["omissionMaxBytes", 0],
      ["omissionMaxBytes", -10],
      ["omissionMaxBytes", 1.5],
      ["omissionMaxPayloads", 0],
      ["omissionMaxPayloads", 5.5],
    ] as Array<[string, unknown]>) {
      const result = parsePiContextManagementBlock({ [key]: bad });
      expect(result.ok, `${key}=${String(bad)} must fail`).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain(key);
      }
    }
  });
});
