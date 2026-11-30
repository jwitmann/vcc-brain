// `mode` is accepted for backward compatibility but behaviorally ignored
// (harmless): pi-tuck detection alone governs override ownership, so "vcc"
// changes nothing. Unknown values still fail loud.
export type PiContextManagementMode = "full" | "vcc";

export type PiContextManagementConfig = {
  readonly enabled: boolean;
  readonly mode: PiContextManagementMode;
  readonly keepRecentTurns: number;
  readonly ratio: number;
  readonly hardCapTokens: number;
  readonly compactOnComplete: boolean;
  readonly compactFloorTokens: number;
};

export const DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG: PiContextManagementConfig = {
  enabled: false,
  mode: "full",
  keepRecentTurns: 3,
  ratio: 0.8,
  hardCapTokens: 250000,
  compactOnComplete: true,
  compactFloorTokens: 32000,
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
): PiConfigResult {
  if (block === null || block === undefined) return { ok: true, value: base };
  if (typeof block !== "object" || Array.isArray(block)) {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.contextManagement" block must be an object.' },
    };
  }
  const record = block as {
    readonly enabled?: unknown;
    readonly mode?: unknown;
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
  if (record.mode !== undefined && record.mode !== "full" && record.mode !== "vcc") {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.contextManagement.mode" option must be "full" or "vcc".' },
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
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
      mode: record.mode === "full" || record.mode === "vcc" ? record.mode : base.mode,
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
    },
  };
}
