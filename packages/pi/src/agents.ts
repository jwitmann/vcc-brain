import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  resolveAgentPolicy,
  type AgentPolicy,
  type AgentPolicyMap,
} from "@jwitmann/vcc-brain-core/agent-policy";

// Pi agent identity for the shared agents policy. Pi subagents run as
// separate headless processes that always pass `--no-session`; forks and
// clones carry the parent path in the session header. Everything else is
// the main agent. The manager throws without a live session, so identity
// fails closed to main (current behavior) instead of breaking the turn.

export const PI_MAIN_AGENT_KEY = "main";

export const PI_SUBAGENT_KEY = "subagent";

export function piAgentKeys(context: Pick<ExtensionContext, "sessionManager">): string[] {
  if (process.argv.includes("--no-session")) {
    return [PI_SUBAGENT_KEY];
  }
  try {
    const header = context.sessionManager.getHeader();
    if (
      header !== null
      && typeof header.parentSession === "string"
      && header.parentSession !== ""
    ) {
      return [PI_SUBAGENT_KEY];
    }
  } catch {
    // No live session: main policy, current behavior.
  }
  return [PI_MAIN_AGENT_KEY];
}

export function resolvePiAgentPolicy(
  policies: AgentPolicyMap,
  context: Pick<ExtensionContext, "sessionManager">,
): AgentPolicy {
  return resolveAgentPolicy(policies, piAgentKeys(context));
}
