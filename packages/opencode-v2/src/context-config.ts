import { DEFAULT_RETENTION, type RetentionPolicy } from "@jwitmann/vcc-brain-core/context/store";
import type { TriggerConfig } from "@jwitmann/vcc-brain-core/context/triggers";
import { failure, success, type Result } from "./utils.ts";
import { readOptionBlock, readOptionBoolean, readOptionNumber } from "./options.ts";

const DAY_MS = 86_400_000;

// Parses the vcc-brain.contextManagement block from ctx.options. Absent means
// the defaults (disabled); a present block with a wrong-typed value is a
// parse failure, not a silent fallback, so misconfiguration surfaces instead
// of quietly running with unintended thresholds.

// No mode key: foreign-engine detection alone governs seam ownership
// (contract: reference/coexistence.md), so there is nothing to declare.
// A stale `mode` key in an existing config is simply an unknown key and
// is ignored; nothing reads it.

export type ContextManagementConfig = {
  readonly enabled: boolean;
  readonly ratio: number;
  readonly hardCapTokens: number;
  readonly keepRecentTurns: number;
  readonly compactOnComplete: boolean;
  readonly compactFloorTokens: number;
  readonly omissionRetentionDays: number | null;
  readonly omissionMaxBytes: number | null;
  readonly omissionMaxPayloads: number | null;
};

export const DEFAULT_CONTEXT_MANAGEMENT_CONFIG: ContextManagementConfig = {
  enabled: false,
  ratio: 0.8,
  hardCapTokens: 250000,
  keepRecentTurns: 3,
  compactOnComplete: true,
  compactFloorTokens: 32000,
  omissionRetentionDays: DEFAULT_RETENTION.maxAgeMs / DAY_MS,
  omissionMaxBytes: DEFAULT_RETENTION.maxBytes,
  omissionMaxPayloads: DEFAULT_RETENTION.maxPayloads,
};

// Shared logic takes TriggerConfig; every adapter module converts through
// this single function.
export function toTriggerConfig(config: ContextManagementConfig): TriggerConfig {
  return {
    ratio: config.ratio,
    hardCapTokens: config.hardCapTokens,
    compactOnComplete: config.compactOnComplete,
    compactFloorTokens: config.compactFloorTokens,
  };
}

export type ConfigError = {
  readonly message: string;
};

export function parseContextManagementConfig(
  options: unknown,
  base: ContextManagementConfig = DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
): Result<ContextManagementConfig, ConfigError> {
  const block = readOptionBlock(options, "contextManagement");
  if (!block.ok) {
    return block;
  }
  return parseContextManagementBlock(block.value, base);
}

// Block-level parser so a project-local file can merge over an already
// parsed base (absent fields inherit the base). The options wrapper above
// preserves the opencode.json contract unchanged.
export function parseContextManagementBlock(
  block: Record<string, unknown> | null,
  base: ContextManagementConfig = DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
): Result<ContextManagementConfig, ConfigError> {
  if (block === null) {
    return success(base);
  }

  const path = "vcc-brain.contextManagement";
  const enabled = readOptionBoolean(path, block, "enabled", base.enabled);
  const ratio = readOptionNumber(path, block, "ratio", base.ratio);
  const hardCapTokens = readOptionNumber(path, block, "hardCapTokens", base.hardCapTokens);
  const keepRecentTurns = readOptionNumber(path, block, "keepRecentTurns", base.keepRecentTurns);
  const compactOnComplete = readOptionBoolean(
    path,
    block,
    "compactOnComplete",
    base.compactOnComplete,
  );
  const compactFloorTokens = readOptionNumber(
    path,
    block,
    "compactFloorTokens",
    base.compactFloorTokens,
  );

  if (!enabled.ok) return enabled;
  if (!ratio.ok) return ratio;
  if (!hardCapTokens.ok) return hardCapTokens;
  if (!keepRecentTurns.ok) return keepRecentTurns;
  if (!compactOnComplete.ok) return compactOnComplete;
  if (!compactFloorTokens.ok) return compactFloorTokens;
  const omissionRetentionDays = readNullablePositiveNumber(
    path,
    block,
    "omissionRetentionDays",
    base.omissionRetentionDays,
    false,
  );
  if (!omissionRetentionDays.ok) return omissionRetentionDays;
  const omissionMaxBytes = readNullablePositiveNumber(
    path,
    block,
    "omissionMaxBytes",
    base.omissionMaxBytes,
    true,
  );
  if (!omissionMaxBytes.ok) return omissionMaxBytes;
  const omissionMaxPayloads = readNullablePositiveNumber(
    path,
    block,
    "omissionMaxPayloads",
    base.omissionMaxPayloads,
    true,
  );
  if (!omissionMaxPayloads.ok) return omissionMaxPayloads;

  return success({
    enabled: enabled.value,
    ratio: ratio.value,
    hardCapTokens: hardCapTokens.value,
    keepRecentTurns: keepRecentTurns.value,
    compactOnComplete: compactOnComplete.value,
    compactFloorTokens: compactFloorTokens.value,
    omissionRetentionDays: omissionRetentionDays.value,
    omissionMaxBytes: omissionMaxBytes.value,
    omissionMaxPayloads: omissionMaxPayloads.value,
  });
}

function readNullablePositiveNumber(
  path: string,
  block: Record<string, unknown>,
  key: string,
  base: number | null,
  integer: boolean,
): Result<number | null, ConfigError> {
  const raw = block[key];
  if (raw === undefined) {
    return success(base);
  }
  if (raw === null) {
    return success(null);
  }
  if (
    typeof raw !== "number"
    || !Number.isFinite(raw)
    || raw <= 0
    || (integer && !Number.isInteger(raw))
  ) {
    const kind = integer ? "integer" : "number";
    return failure({
      message: `The "${path}.${key}" option must be a positive ${kind} or null.`,
    });
  }
  return success(raw);
}

export function toRetentionPolicy(
  config: Pick<
    ContextManagementConfig,
    "omissionRetentionDays" | "omissionMaxBytes" | "omissionMaxPayloads"
  >,
): RetentionPolicy {
  return {
    maxAgeMs: config.omissionRetentionDays === null ? null : config.omissionRetentionDays * DAY_MS,
    maxBytes: config.omissionMaxBytes,
    maxPayloads: config.omissionMaxPayloads,
  };
}
