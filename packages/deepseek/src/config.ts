import {
  type AgentPolicyMap,
  parseAgentPolicyMap,
  resolveProjectField,
} from "@jwitmann/vcc-brain-core/agent-policy";
import type { TriggerConfig } from "@jwitmann/vcc-brain-core/context/triggers";
import {
  DEFAULT_REDACT_POLICY,
  parseRedactBlock as parseCoreRedactBlock,
  type RedactPolicy,
} from "@jwitmann/vcc-brain-core/redact/policy";

import { failure, type Result, success } from "./utils.ts";

// DSH plugin configuration. Unlike OpenCode's `ctx.options`, a Cordis
// plugin receives `config:` overrides for its loader row (id-targeted
// `cordis.patch.yml` `config:` or bundle config) as the second `apply`
// argument. No schemastery `Config` schema is exported, so Cordis passes
// the plain object to `apply`, which validates it with
// `parseVccBrainConfig` (returning a Result, never throwing for bad shape
// or ranges): on error `apply` warns once per activation via `context.logger.warn`
// (`vcc-brain: ignoring invalid config: ...`) and falls back to
// DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG. Per-project `<project>/.vcc-brain/config.json`
// `contextManagement` overrides merge field-by-field over this base.
//
// The `contextManagement`, `brainUpdates`, and `preambleRefresh` master
// switches and `contextManagement.pruneToolResults` all default OFF, so a
// plugin with no config enables no proactive features (redact still
// defaults on like other harnesses).

export type ContextManagementConfig = {
  readonly enabled: boolean;
  readonly ratio: number;
  readonly hardCapTokens: number;
  // Reserved: parsed for config compatibility with the opencode adapters, but
  // no llm/stream trim path exists in this adapter. Host pruneSession prunes
  // every surface tool result above the pruner's own thresholdChars and takes
  // no turn-range filter, so keepRecentTurns does not bound pruning.
  readonly keepRecentTurns: number;
  readonly compactOnComplete: boolean;
  readonly compactFloorTokens: number;
  // Generic Brain-side retained-tail reserve and minimum estimated
  // compactable-span floor for task-complete stashing. Independent of any
  // backend's own retention settings; 0 disables the span floor.
  readonly compactTailReserveTokens: number;
  readonly compactMinSpanTokens: number;
  // Opt-in active tool-result pruning via host toolResultPruner.pruneSession
  // at completed turn/end below backend compaction thresholdRatio. Runs in
  // both backstop and dsh-compaction-vcc coexistence; default off.
  readonly pruneToolResults: boolean;
  readonly pruneThresholdRatio: number;
  readonly pruneFloorTokens: number;
};

export type BrainUpdatesConfig = {
  readonly enabled: boolean;
  readonly toolCallThreshold: number;
};

export type PreambleRefreshConfig = {
  readonly enabled: boolean;
};

export type VccBrainDeepseekConfig = {
  readonly contextManagement: ContextManagementConfig;
  readonly brainUpdates: BrainUpdatesConfig;
  readonly preambleRefresh: PreambleRefreshConfig;
  readonly redact: RedactPolicy;
  readonly agents: AgentPolicyMap;
};

export const DEFAULT_CONTEXT_MANAGEMENT_CONFIG: ContextManagementConfig = {
  enabled: false,
  ratio: 0.8,
  hardCapTokens: 250000,
  keepRecentTurns: 3,
  compactOnComplete: true,
  compactFloorTokens: 32000,
  compactTailReserveTokens: 20000,
  compactMinSpanTokens: 8000,
  pruneToolResults: false,
  pruneThresholdRatio: 0.4,
  pruneFloorTokens: 16000,
};

export const DEFAULT_BRAIN_UPDATES_CONFIG: BrainUpdatesConfig = {
  enabled: false,
  toolCallThreshold: 25,
};

export const DEFAULT_PREAMBLE_REFRESH_CONFIG: PreambleRefreshConfig = {
  enabled: false,
};

export const DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG: VccBrainDeepseekConfig = {
  contextManagement: DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  brainUpdates: DEFAULT_BRAIN_UPDATES_CONFIG,
  preambleRefresh: DEFAULT_PREAMBLE_REFRESH_CONFIG,
  redact: DEFAULT_REDACT_POLICY,
  agents: new Map(),
};

export type ConfigError = {
  readonly message: string;
};

function readBoolean(
  path: string,
  block: Record<string, unknown>,
  key: string,
  fallback: boolean,
): Result<boolean, ConfigError> {
  const value = block[key];
  if (value === undefined) return success(fallback);
  if (typeof value !== "boolean") {
    return failure({ message: `The "${path}.${key}" option must be a boolean.` });
  }
  return success(value);
}

function readNumber(
  path: string,
  block: Record<string, unknown>,
  key: string,
  fallback: number,
): Result<number, ConfigError> {
  const value = block[key];
  if (value === undefined) return success(fallback);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return failure({ message: `The "${path}.${key}" option must be a number.` });
  }
  return success(value);
}

function readBlock(
  input: unknown,
  key: string,
): Result<Record<string, unknown> | null, ConfigError> {
  if (typeof input !== "object" || input === null) return success(null);
  const section = (input as Record<string, unknown>)[key];
  if (section === null || section === undefined) return success(null);
  if (typeof section !== "object" || Array.isArray(section)) {
    return failure({ message: `The "${key}" option must be an object.` });
  }
  return success(section as Record<string, unknown>);
}

// Normalizes raw plugin config (the second `apply` argument) into a
// Result over built-in defaults. Absent blocks use built-in defaults;
// a wrong-typed value or out-of-range number fails its block and the
// `parseVccBrainConfig` Result rather than returning a partial config,
// never throwing. `apply` handles that failure by warning once per
// activation and using DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG, while
// project-config merging merges
// valid project blocks over base blocks via resolveProjectField.
export function parseVccBrainConfig(input: unknown): Result<VccBrainDeepseekConfig, ConfigError> {
  const contextBlock = readBlock(input, "contextManagement");
  if (!contextBlock.ok) return contextBlock;
  const brainBlock = readBlock(input, "brainUpdates");
  if (!brainBlock.ok) return brainBlock;
  const refreshBlock = readBlock(input, "preambleRefresh");
  if (!refreshBlock.ok) return refreshBlock;
  const redactBlock = readBlock(input, "redact");
  if (!redactBlock.ok) return redactBlock;
  const agentsBlock = readBlock(input, "agents");
  if (!agentsBlock.ok) return agentsBlock;

  const contextManagement = parseContextManagementBlock(contextBlock.value);
  if (!contextManagement.ok) return contextManagement;
  const brainUpdates = parseBrainUpdatesBlock(brainBlock.value);
  if (!brainUpdates.ok) return brainUpdates;
  const preambleRefresh = parsePreambleRefreshBlock(refreshBlock.value);
  if (!preambleRefresh.ok) return preambleRefresh;
  const redact = parseCoreRedactBlock(redactBlock.value, DEFAULT_REDACT_POLICY, "redact");
  if (!redact.ok) return redact;
  const agents = parseAgentsBlock(agentsBlock.value, new Map());
  if (!agents.ok) return agents;

  return success({
    contextManagement: contextManagement.value,
    brainUpdates: brainUpdates.value,
    preambleRefresh: preambleRefresh.value,
    redact: redact.value,
    agents: agents.value,
  });
}

function parseContextManagementBlock(
  block: Record<string, unknown> | null,
  base: ContextManagementConfig = DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
): Result<ContextManagementConfig, ConfigError> {
  if (block === null) return success(base);
  const path = "contextManagement";
  const enabled = readBoolean(path, block, "enabled", base.enabled);
  const ratio = readNumber(path, block, "ratio", base.ratio);
  const hardCapTokens = readNumber(path, block, "hardCapTokens", base.hardCapTokens);
  const keepRecentTurns = readNumber(path, block, "keepRecentTurns", base.keepRecentTurns);
  const compactOnComplete = readBoolean(path, block, "compactOnComplete", base.compactOnComplete);
  const compactFloorTokens = readNumber(path, block, "compactFloorTokens", base.compactFloorTokens);
  const compactTailReserveTokens = readNumber(
    path,
    block,
    "compactTailReserveTokens",
    base.compactTailReserveTokens,
  );
  const compactMinSpanTokens = readNumber(
    path,
    block,
    "compactMinSpanTokens",
    base.compactMinSpanTokens,
  );
  const pruneToolResults = readBoolean(path, block, "pruneToolResults", base.pruneToolResults);
  const pruneThresholdRatio = readNumber(
    path,
    block,
    "pruneThresholdRatio",
    base.pruneThresholdRatio,
  );
  const pruneFloorTokens = readNumber(path, block, "pruneFloorTokens", base.pruneFloorTokens);
  if (!enabled.ok) return enabled;
  if (!ratio.ok) return ratio;
  if (!hardCapTokens.ok) return hardCapTokens;
  if (!keepRecentTurns.ok) return keepRecentTurns;
  if (!compactOnComplete.ok) return compactOnComplete;
  if (!compactFloorTokens.ok) return compactFloorTokens;
  if (!compactTailReserveTokens.ok) return compactTailReserveTokens;
  if (!compactMinSpanTokens.ok) return compactMinSpanTokens;
  if (!pruneToolResults.ok) return pruneToolResults;
  if (!pruneThresholdRatio.ok) return pruneThresholdRatio;
  if (!pruneFloorTokens.ok) return pruneFloorTokens;
  if (ratio.value <= 0 || ratio.value > 1) {
    return failure({ message: `The "${path}.ratio" option must be in (0, 1].` });
  }
  if (pruneThresholdRatio.value <= 0 || pruneThresholdRatio.value > 1) {
    return failure({ message: `The "${path}.pruneThresholdRatio" option must be in (0, 1].` });
  }
  for (const [key, value] of [
    ["hardCapTokens", hardCapTokens.value],
    ["keepRecentTurns", keepRecentTurns.value],
    ["compactFloorTokens", compactFloorTokens.value],
    ["compactTailReserveTokens", compactTailReserveTokens.value],
    ["compactMinSpanTokens", compactMinSpanTokens.value],
    ["pruneFloorTokens", pruneFloorTokens.value],
  ] as const) {
    if (value < 0) {
      return failure({ message: `The "${path}.${key}" option must be non-negative.` });
    }
  }
  if (!Number.isInteger(keepRecentTurns.value)) {
    return failure({ message: `The "${path}.keepRecentTurns" option must be an integer.` });
  }
  return success({
    enabled: enabled.value,
    ratio: ratio.value,
    hardCapTokens: hardCapTokens.value,
    keepRecentTurns: keepRecentTurns.value,
    compactOnComplete: compactOnComplete.value,
    compactFloorTokens: compactFloorTokens.value,
    compactTailReserveTokens: compactTailReserveTokens.value,
    compactMinSpanTokens: compactMinSpanTokens.value,
    pruneToolResults: pruneToolResults.value,
    pruneThresholdRatio: pruneThresholdRatio.value,
    pruneFloorTokens: pruneFloorTokens.value,
  });
}

function parseBrainUpdatesBlock(
  block: Record<string, unknown> | null,
  base: BrainUpdatesConfig = DEFAULT_BRAIN_UPDATES_CONFIG,
): Result<BrainUpdatesConfig, ConfigError> {
  if (block === null) return success(base);
  const path = "brainUpdates";
  const enabled = readBoolean(path, block, "enabled", base.enabled);
  if (!enabled.ok) return enabled;
  const threshold = readNumber(path, block, "toolCallThreshold", base.toolCallThreshold);
  if (!threshold.ok) return threshold;
  if (!Number.isInteger(threshold.value) || threshold.value <= 0) {
    return failure({
      message: `The "${path}.toolCallThreshold" option must be a positive integer.`,
    });
  }
  return success({ enabled: enabled.value, toolCallThreshold: threshold.value });
}

function parsePreambleRefreshBlock(
  block: Record<string, unknown> | null,
  base: PreambleRefreshConfig = DEFAULT_PREAMBLE_REFRESH_CONFIG,
): Result<PreambleRefreshConfig, ConfigError> {
  if (block === null) return success(base);
  const enabled = readBoolean("preambleRefresh", block, "enabled", base.enabled);
  if (!enabled.ok) return enabled;
  return success({ enabled: enabled.value });
}

function parseAgentsBlock(
  block: Record<string, unknown> | null,
  base: AgentPolicyMap,
): Result<AgentPolicyMap, ConfigError> {
  if (block === null) return success(base);
  return parseAgentPolicyMap(block, base);
}

// Project-local override: `.vcc-brain/config.json` (legacy `.operator/config.json`
// also checked) parsed over a base
// (normally the profile config) so absent fields inherit the base.
// Per-block fallback: an invalid block warns and keeps the base block
// while valid sibling blocks still merge. A non-object root discards the
// whole file. Unknown keys are ignored, as in the profile parser.
export type ProjectConfigOutcome = {
  readonly config: VccBrainDeepseekConfig;
  readonly warnings: readonly string[];
};

export function parseProjectConfig(
  raw: unknown,
  base: VccBrainDeepseekConfig,
): ProjectConfigOutcome {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { config: base, warnings: ["The project config must be an object."] };
  }
  const input = raw as Record<string, unknown>;
  const warnings: string[] = [];
  const contextBlock = readBlock(input, "contextManagement");
  const brainBlock = readBlock(input, "brainUpdates");
  const refreshBlock = readBlock(input, "preambleRefresh");
  const redactBlock = readBlock(input, "redact");
  const agentsBlock = readBlock(input, "agents");
  for (const block of [contextBlock, brainBlock, refreshBlock, redactBlock, agentsBlock]) {
    if (!block.ok) warnings.push(block.error.message);
  }
  const contextManagement = resolveProjectField(
    contextBlock,
    base.contextManagement,
    parseContextManagementBlock,
    warnings,
  );
  const brainUpdates = resolveProjectField(
    brainBlock,
    base.brainUpdates,
    parseBrainUpdatesBlock,
    warnings,
  );
  const preambleRefresh = resolveProjectField(
    refreshBlock,
    base.preambleRefresh,
    parsePreambleRefreshBlock,
    warnings,
  );
  const redact = resolveProjectField(
    redactBlock,
    base.redact,
    (block, basePolicy) => parseCoreRedactBlock(block, basePolicy, "redact"),
    warnings,
  );
  const agents = resolveProjectField(agentsBlock, base.agents, parseAgentsBlock, warnings);
  return {
    config: { contextManagement, brainUpdates, preambleRefresh, redact, agents },
    warnings,
  };
}

// Shared trigger-config view for core's evaluateTrigger: the DSH port keeps
// the same knob semantics as the opencode adapters so behavior transfers,
// while the values originate from Cordis plugin config above.
export function toTriggerConfig(config: ContextManagementConfig): TriggerConfig {
  return {
    ratio: config.ratio,
    hardCapTokens: config.hardCapTokens,
    compactOnComplete: config.compactOnComplete,
    compactFloorTokens: config.compactFloorTokens,
  };
}
