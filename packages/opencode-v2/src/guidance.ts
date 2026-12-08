import {
  DEFAULT_POLICY_KEY,
  resolveAgentGuidanceText,
  type AgentPolicyMap,
} from "@jwitmann/vcc-brain-core/agent-policy";

// Agent-specific guidance text, resolved once per setup. File references
// resolve against the session project directory (agent briefs are project
// artifacts, like `.vcc-brain/` itself); absolute paths pass through. Reads
// and combination live in core so every adapter resolves guidance the same
// way; this module only maps the results per agent name.
export async function resolveAgentGuidance(
  policies: AgentPolicyMap,
  projectDirectory: string,
  warn: (message: string) => void,
): Promise<Map<string, string>> {
  const warned = new Set<string>();
  const texts = new Map<string, string>();
  for (const [name, policy] of policies) {
    const text = await resolveAgentGuidanceText(policy, projectDirectory, warned, warn);
    if (text !== "") {
      texts.set(name, text);
    }
  }
  return texts;
}

export function guidanceForAgent(texts: ReadonlyMap<string, string>, agentID: string): string {
  return texts.get(agentID) ?? texts.get(DEFAULT_POLICY_KEY) ?? "";
}
