import {
  type AgentPolicy,
  type AgentPolicyMap,
  parseAgentPolicyMap,
} from "@jwitmann/vcc-brain-core/agent-policy";
import {
  DEFAULT_REDACT_POLICY,
  parseRedactBlock,
  type RedactPolicy,
} from "@jwitmann/vcc-brain-core/redact/policy";
import type { PiConfigResult } from "./context-config.ts";
import { readPiProjectConfigBlock } from "./context-handler.ts";

// Pi brain-update, preamble-refresh, agent-policy, and redaction config:
// flat top-level `brainUpdates`, `preambleRefresh`, `agents`, and `redact`
// blocks in `<project>/.vcc-brain/config.json` (legacy `.operator/config.json`
// fallback, no `vcc-brain` wrapper, no settings.json layer). Absent file or
// absent block means the defaults (all disabled except redaction, which
// defaults on); a present block with a wrong-typed value is a parse failure,
// never a silent fallback.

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
      error: { message: 'The "brainUpdates" block must be an object.' },
    };
  }
  const record = block as {
    readonly enabled?: unknown;
    readonly toolCallThreshold?: unknown;
  };
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return {
      ok: false,
      error: { message: 'The "brainUpdates.enabled" option must be a boolean.' },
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
        message: 'The "brainUpdates.toolCallThreshold" option must be a positive integer.',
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
      error: { message: 'The "preambleRefresh" block must be an object.' },
    };
  }
  const record = block as { readonly enabled?: unknown };
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return {
      ok: false,
      error: { message: 'The "preambleRefresh.enabled" option must be a boolean.' },
    };
  }
  return {
    ok: true,
    value: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
    },
  };
}

export function parsePiAgentsBlock(block: unknown): PiConfigResult<AgentPolicyMap> {
  const parsed = parseAgentPolicyMap(block, undefined);
  if (!parsed.ok) {
    return { ok: false, error: { message: parsed.error.message } };
  }
  return { ok: true, value: parsed.value };
}

// Reads all four flat blocks from `<project>/.vcc-brain/config.json` via
// the shared project-config reader. Absent file or absent block means the
// defaults; a present block with wrong-typed values throws fail-loud,
// matching loadPiContextConfig.
export async function loadPiBrainConfigs(
  projectDirectory: string,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<{
  readonly brainUpdates: PiBrainUpdatesConfig;
  readonly preambleRefresh: PiPreambleRefreshConfig;
  readonly redact: RedactPolicy;
  readonly agents: AgentPolicyMap;
}> {
  const brain = await (loadBlock ?? (() => readPiProjectConfigBlock(projectDirectory)))();
  if (brain === undefined) {
    return {
      brainUpdates: DEFAULT_PI_BRAIN_UPDATES_CONFIG,
      preambleRefresh: DEFAULT_PI_PREAMBLE_REFRESH_CONFIG,
      redact: DEFAULT_REDACT_POLICY,
      agents: new Map<string, AgentPolicy>(),
    };
  }
  const record =
    typeof brain === "object" && brain !== null
      ? (brain as {
          readonly brainUpdates?: unknown;
          readonly preambleRefresh?: unknown;
          readonly redact?: unknown;
          readonly agents?: unknown;
        })
      : {};
  const updates = parsePiBrainUpdatesBlock(record.brainUpdates);
  if (!updates.ok) {
    throw new Error(`VCC Brain: ${updates.error.message}`);
  }
  const refresh = parsePiPreambleRefreshBlock(record.preambleRefresh);
  if (!refresh.ok) {
    throw new Error(`VCC Brain: ${refresh.error.message}`);
  }
  const redact = parseRedactBlock(record.redact, undefined, "redact");
  if (!redact.ok) {
    throw new Error(`VCC Brain: ${redact.error.message}`);
  }
  const agents = parsePiAgentsBlock(record.agents);
  if (!agents.ok) {
    throw new Error(`VCC Brain: ${agents.error.message}`);
  }
  return {
    brainUpdates: updates.value,
    preambleRefresh: refresh.value,
    redact: redact.value,
    agents: agents.value,
  };
}
