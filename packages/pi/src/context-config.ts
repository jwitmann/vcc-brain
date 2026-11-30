export type PiContextManagementMode = "full" | "vcc";

export type PiContextManagementConfig = {
  readonly enabled: boolean;
  readonly mode: PiContextManagementMode;
  readonly keepRecentTurns: number;
};

export const DEFAULT_PI_CONTEXT_MANAGEMENT_CONFIG: PiContextManagementConfig = {
  enabled: false,
  mode: "full",
  keepRecentTurns: 3,
};

export type PiConfigError = {
  readonly message: string;
};

export type PiConfigResult =
  | { readonly ok: true; readonly value: PiContextManagementConfig }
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
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
      mode: record.mode === "full" || record.mode === "vcc" ? record.mode : base.mode,
      keepRecentTurns:
        typeof record.keepRecentTurns === "number"
          ? Math.floor(record.keepRecentTurns)
          : base.keepRecentTurns,
    },
  };
}

export function isFullPiContextMode(config: { readonly mode: PiContextManagementMode }): boolean {
  return config.mode === "full";
}
