import { DEFAULT_RETENTION, type RetentionPolicy } from "@jwitmann/vcc-brain-core/context/store";

// No mode key: pi-tuck detection alone governs override ownership
// (contract: reference/coexistence.md), so there is nothing to declare.
// A stale `mode` key in an existing config is simply an unknown key and
// is ignored; nothing reads it.

export type PiContextManagementConfig = {
  readonly enabled: boolean;
  readonly keepRecentTurns: number;
  readonly ratio: number;
  readonly hardCapTokens: number;
  readonly compactOnComplete: boolean;
  readonly compactFloorTokens: number;
  readonly omissionRetentionDays: number | null;
  readonly omissionMaxBytes: number | null;
  readonly omissionMaxPayloads: number | null;
};

const DAY_MS = 86_400_000;

export const DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG: PiContextManagementConfig = {
  enabled: false,
  keepRecentTurns: 3,
  ratio: 0.8,
  hardCapTokens: 250000,
  compactOnComplete: true,
  compactFloorTokens: 32000,
  omissionRetentionDays: DEFAULT_RETENTION.maxAgeMs / DAY_MS,
  omissionMaxBytes: DEFAULT_RETENTION.maxBytes,
  omissionMaxPayloads: DEFAULT_RETENTION.maxPayloads,
};

export type PiConfigError = {
  readonly message: string;
};

export type PiConfigResult<T = PiContextManagementConfig> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PiConfigError };

// Fail-loud like packages/opencode-v2/src/context-config.ts: a present block
// with a wrong-typed value is a parse failure, never a silent fallback.
// Absent block (null/undefined) means the defaults.
export function parsePiContextManagementBlock(
  block: unknown,
  base: PiContextManagementConfig = DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG,
): PiConfigResult<PiContextManagementConfig> {
  if (block === null || block === undefined) return { ok: true, value: base };
  if (typeof block !== "object" || Array.isArray(block)) {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.contextManagement" block must be an object.' },
    };
  }
  const record = block as {
    readonly enabled?: unknown;
    readonly keepRecentTurns?: unknown;
    readonly ratio?: unknown;
    readonly hardCapTokens?: unknown;
    readonly compactOnComplete?: unknown;
    readonly compactFloorTokens?: unknown;
  };
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.contextManagement.enabled" option must be a boolean.' },
    };
  }
  if (
    record.keepRecentTurns !== undefined
    && (typeof record.keepRecentTurns !== "number"
      || !Number.isFinite(record.keepRecentTurns)
      || (record.keepRecentTurns as number) < 0)
  ) {
    return {
      ok: false,
      error: {
        message:
          'The "vcc-brain.contextManagement.keepRecentTurns" option must be a non-negative number.',
      },
    };
  }
  if (
    record.ratio !== undefined
    && (typeof record.ratio !== "number"
      || !Number.isFinite(record.ratio)
      || (record.ratio as number) <= 0)
  ) {
    return {
      ok: false,
      error: {
        message: 'The "vcc-brain.contextManagement.ratio" option must be a positive number.',
      },
    };
  }
  if (
    record.hardCapTokens !== undefined
    && (typeof record.hardCapTokens !== "number"
      || !Number.isFinite(record.hardCapTokens)
      || (record.hardCapTokens as number) <= 0)
  ) {
    return {
      ok: false,
      error: {
        message:
          'The "vcc-brain.contextManagement.hardCapTokens" option must be a positive number.',
      },
    };
  }
  if (record.compactOnComplete !== undefined && typeof record.compactOnComplete !== "boolean") {
    return {
      ok: false,
      error: {
        message: 'The "vcc-brain.contextManagement.compactOnComplete" option must be a boolean.',
      },
    };
  }
  if (
    record.compactFloorTokens !== undefined
    && (typeof record.compactFloorTokens !== "number"
      || !Number.isFinite(record.compactFloorTokens)
      || (record.compactFloorTokens as number) < 0)
  ) {
    return {
      ok: false,
      error: {
        message:
          'The "vcc-brain.contextManagement.compactFloorTokens" option must be a non-negative number.',
      },
    };
  }
  const omissionRetentionDays = readNullablePositiveNumber(
    "omissionRetentionDays",
    record,
    base.omissionRetentionDays,
    false,
  );
  if (!omissionRetentionDays.ok) return omissionRetentionDays;
  const omissionMaxBytes = readNullablePositiveNumber(
    "omissionMaxBytes",
    record,
    base.omissionMaxBytes,
    true,
  );
  if (!omissionMaxBytes.ok) return omissionMaxBytes;
  const omissionMaxPayloads = readNullablePositiveNumber(
    "omissionMaxPayloads",
    record,
    base.omissionMaxPayloads,
    true,
  );
  if (!omissionMaxPayloads.ok) return omissionMaxPayloads;
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
      keepRecentTurns:
        typeof record.keepRecentTurns === "number"
          ? Math.floor(record.keepRecentTurns)
          : base.keepRecentTurns,
      ratio: typeof record.ratio === "number" ? record.ratio : base.ratio,
      hardCapTokens:
        typeof record.hardCapTokens === "number" ? record.hardCapTokens : base.hardCapTokens,
      compactOnComplete:
        typeof record.compactOnComplete === "boolean"
          ? record.compactOnComplete
          : base.compactOnComplete,
      compactFloorTokens:
        typeof record.compactFloorTokens === "number"
          ? Math.floor(record.compactFloorTokens)
          : base.compactFloorTokens,
      omissionRetentionDays: omissionRetentionDays.value,
      omissionMaxBytes: omissionMaxBytes.value,
      omissionMaxPayloads: omissionMaxPayloads.value,
    },
  };
}

function readNullablePositiveNumber(
  key: string,
  record: Record<string, unknown>,
  base: number | null,
  integer: boolean,
): PiConfigResult<number | null> {
  const raw = record[key];
  if (raw === undefined) {
    return { ok: true, value: base };
  }
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (
    typeof raw !== "number"
    || !Number.isFinite(raw)
    || raw <= 0
    || (integer && !Number.isInteger(raw))
  ) {
    const kind = integer ? "integer" : "number";
    return {
      ok: false,
      error: {
        message: `The "vcc-brain.contextManagement.${key}" option must be a positive ${kind} or null.`,
      },
    };
  }
  return { ok: true, value: raw };
}

export function toPiRetentionPolicy(
  config: Pick<
    PiContextManagementConfig,
    "omissionRetentionDays" | "omissionMaxBytes" | "omissionMaxPayloads"
  >,
): RetentionPolicy {
  return {
    maxAgeMs: config.omissionRetentionDays === null ? null : config.omissionRetentionDays * DAY_MS,
    maxBytes: config.omissionMaxBytes,
    maxPayloads: config.omissionMaxPayloads,
  };
}
