import { homedir } from "node:os";

import type { PiConfigResult } from "./context-config.ts";
import { readPiVccBrainBlock } from "./context-handler.ts";

// Pi brain-update and preamble-refresh config: the `brainUpdates` and
// `preambleRefresh` blocks of the `vcc-brain` object in the Pi settings
// file (`~/.pi/agent/settings.json`). Mirrors the opencode-v2
// `operator.brainUpdates` / `operator.preambleRefresh` contract: absent
// block means the defaults (both disabled); a present block with a
// wrong-typed value is a parse failure, never a silent fallback.

export type PiBrainUpdatesConfig = {
  readonly enabled: boolean;
  readonly toolCallThreshold: number;
};

export const DEFAULT_PI_BRAIN_UPDATES_CONFIG: PiBrainUpdatesConfig = {
  enabled: false,
  toolCallThreshold: 25,
};

export type PiPreambleRefreshConfig = {
  readonly enabled: boolean;
};

export const DEFAULT_PI_PREAMBLE_REFRESH_CONFIG: PiPreambleRefreshConfig = {
  enabled: false,
};

export function parsePiBrainUpdatesBlock(
  block: unknown,
  base: PiBrainUpdatesConfig = DEFAULT_PI_BRAIN_UPDATES_CONFIG,
): PiConfigResult<PiBrainUpdatesConfig> {
  if (block === null || block === undefined) return { ok: true, value: base };
  if (typeof block !== "object" || Array.isArray(block)) {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.brainUpdates" block must be an object.' },
    };
  }
  const record = block as {
    readonly enabled?: unknown;
    readonly toolCallThreshold?: unknown;
  };
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.brainUpdates.enabled" option must be a boolean.' },
    };
  }
  if (
    record.toolCallThreshold !== undefined
    && (typeof record.toolCallThreshold !== "number"
      || !Number.isInteger(record.toolCallThreshold)
      || (record.toolCallThreshold as number) <= 0)
  ) {
    return {
      ok: false,
      error: {
        message:
          'The "vcc-brain.brainUpdates.toolCallThreshold" option must be a positive integer.',
      },
    };
  }
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
      toolCallThreshold:
        typeof record.toolCallThreshold === "number"
          ? record.toolCallThreshold
          : base.toolCallThreshold,
    },
  };
}

export function parsePiPreambleRefreshBlock(
  block: unknown,
  base: PiPreambleRefreshConfig = DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
): PiConfigResult<PiPreambleRefreshConfig> {
  if (block === null || block === undefined) return { ok: true, value: base };
  if (typeof block !== "object" || Array.isArray(block)) {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.preambleRefresh" block must be an object.' },
    };
  }
  const record = block as { readonly enabled?: unknown };
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return {
      ok: false,
      error: { message: 'The "vcc-brain.preambleRefresh.enabled" option must be a boolean.' },
    };
  }
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
    },
  };
}

// Reads both blocks via the shared settings-file reader. Absent file or
// absent `vcc-brain` object means the defaults; a present block with
// wrong-typed values throws fail-loud, matching loadPiContextConfig.
export async function loadPiBrainConfigs(
  home: string = homedir(),
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<{
  readonly brainUpdates: PiBrainUpdatesConfig;
  readonly preambleRefresh: PiPreambleRefreshConfig;
}> {
  const brain = await (loadBlock ?? (() => readPiVccBrainBlock(home)))();
  if (brain === undefined) {
    return {
      brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
      preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
    };
  }
  const record =
    typeof brain === "object" && brain !== null
      ? (brain as { readonly brainUpdates?: unknown; readonly preambleRefresh?: unknown })
      : {};
  const updates = parsePiBrainUpdatesBlock(record.brainUpdates);
  if (!updates.ok) {
    throw new Error(`VCC Brain: ${updates.error.message}`);
  }
  const refresh = parsePiPreambleRefreshBlock(record.preambleRefresh);
  if (!refresh.ok) {
    throw new Error(`VCC Brain: ${refresh.error.message}`);
  }
  return { brainUpdates: updates.value, preambleRefresh: refresh.value };
}
