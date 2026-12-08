import { failure, success, type Result } from "./utils.ts";
import { readOptionBlock, readOptionBoolean } from "./options.ts";
import type { ConfigError } from "./context-config.ts";

// Parses the vcc-brain.agents block: per-agent overrides for the two
// memory-context surfaces the preamble hook composes per request —
// context injection and the brain-update maintenance reminder. Absent
// block means the base policies (defaults to the default policy for every
// agent); a present block with a wrong-typed value is a parse failure,
// not a silent fallback. Matches the sibling *-config module shape:
// parse<Feature>Config threads a base through parse<Feature>Block. The
// map stays sparse by necessity (agent IDs are open-ended, so no
// defaults-filled dense value exists); resolveAgentPolicy applies the
// per-agent default at read time.

export type AgentPreamblePolicy = {
  readonly memoryContext: boolean;
  readonly maintenance: boolean;
};

export const DEFAULT_AGENT_PREAMBLE_POLICY: AgentPreamblePolicy = {
  memoryContext: true,
  maintenance: true,
};

export type AgentPreamblePolicyMap = ReadonlyMap<string, AgentPreamblePolicy>;

export const DEFAULT_AGENTS_CONFIG: AgentPreamblePolicyMap = new Map<string, AgentPreamblePolicy>();

export function parseAgentsConfig(
  options: unknown,
  base: AgentPreamblePolicyMap = DEFAULT_AGENTS_CONFIG,
): Result<AgentPreamblePolicyMap, ConfigError> {
  const block = readOptionBlock(options, "agents");
  if (!block.ok) {
    return block;
  }
  return parseAgentsBlock(block.value, base);
}

export function parseAgentsBlock(
  block: Record<string, unknown> | null,
  base: AgentPreamblePolicyMap = DEFAULT_AGENTS_CONFIG,
): Result<AgentPreamblePolicyMap, ConfigError> {
  if (block === null) {
    return success(base);
  }
  const policies = new Map<string, AgentPreamblePolicy>(base);
  for (const agentID of Object.keys(block)) {
    const parsed = parseAgentPolicy(
      agentID,
      block[agentID],
      policies.get(agentID) ?? DEFAULT_AGENT_PREAMBLE_POLICY,
    );
    if (!parsed.ok) {
      return parsed;
    }
    policies.set(agentID, parsed.value);
  }
  return success(policies);
}

export function parseAgentPolicy(
  agentID: string,
  override: unknown,
  base: AgentPreamblePolicy = DEFAULT_AGENT_PREAMBLE_POLICY,
): Result<AgentPreamblePolicy, ConfigError> {
  const path = `vcc-brain.agents.${agentID}`;
  if (override === null) {
    return failure({ message: `The "${path}" option must be an object.` });
  }
  if (override === undefined) {
    return success({ ...base });
  }
  if (typeof override !== "object" || Array.isArray(override)) {
    return failure({ message: `The "${path}" option must be an object.` });
  }
  const block = override as Record<string, unknown>;
  const memoryContext = readOptionBoolean(
    `${path}.memoryContext`,
    block,
    "memoryContext",
    base.memoryContext,
  );
  if (!memoryContext.ok) {
    return memoryContext;
  }
  const maintenance = readOptionBoolean(
    `${path}.maintenance`,
    block,
    "maintenance",
    base.maintenance,
  );
  if (!maintenance.ok) {
    return maintenance;
  }
  return success({ memoryContext: memoryContext.value, maintenance: maintenance.value });
}

export function resolveAgentPolicy(
  policies: AgentPreamblePolicyMap,
  agentID: string,
): AgentPreamblePolicy {
  return policies.get(agentID) ?? DEFAULT_AGENT_PREAMBLE_POLICY;
}
