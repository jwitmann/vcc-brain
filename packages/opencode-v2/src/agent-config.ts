import {
  parseAgentPolicyMap,
  resolveAgentPolicy as resolveCoreAgentPolicy,
  type AgentPolicy,
  type AgentPolicyMap,
} from "@jwitmann/vcc-brain-core/agent-policy";
import { readOptionBlock } from "./options.ts";
import type { ConfigError } from "./context-config.ts";
import type { Result } from "./utils.ts";

// Adapter-idiom façade over the shared core agents contract: per-agent
// overrides for the memory-context surfaces the preamble hook composes per
// request — context injection, the brain-update maintenance reminder, and
// agent-specific guidance. Parsing, resolution, and budgets live in core so
// every adapter enforces the same shape; this module only adapts the
// option/block inputs and the single-key lookup to that contract. Absent
// block means the base policies; a present block with a wrong-typed value
// is a parse failure, not a silent fallback.

export type {
  AgentPolicy as AgentPreamblePolicy,
  AgentPolicyMap as AgentPreamblePolicyMap,
} from "@jwitmann/vcc-brain-core/agent-policy";

export const DEFAULT_AGENTS_CONFIG: AgentPolicyMap = new Map<string, AgentPolicy>();

export function parseAgentsConfig(
  options: unknown,
  base: AgentPolicyMap | undefined,
): Result<AgentPolicyMap, ConfigError> {
  const block = readOptionBlock(options, "agents");
  if (!block.ok) {
    return block;
  }
  return parseAgentsBlock(block.value, base);
}

export function parseAgentsBlock(
  block: Record<string, unknown> | null,
  base: AgentPolicyMap | undefined,
): Result<AgentPolicyMap, ConfigError> {
  return parseAgentPolicyMap(block, base);
}

export function resolveAgentPolicy(policies: AgentPolicyMap, agentID: string): AgentPolicy {
  return resolveCoreAgentPolicy(policies, [agentID]);
}
