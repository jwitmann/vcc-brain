// DeepSeek agent identity for the shared agents policy. The assemble hook
// hands us the live runtime Agent: its session carries the creation
// metadata when the harness exposes it (`meta` or `header` holding the
// `agentPreset` name, the `subagent` origin, or the fork `parentSession`),
// and a child created for delegation carries its owner on `parentAgent`.
// Every read is defensive: an unrecognized shape resolves the main key, so
// the default policy (current behavior) applies instead of failing the
// request. Documented in the DeepSeek implementation spec; verified field by
// field in agents.test.ts with harness-shaped fakes.

export const DSH_MAIN_AGENT_KEY = "main";

export const DSH_SUBAGENT_KEY = "subagent";

function sessionRecords(agent: unknown): readonly Record<string, unknown>[] {
  if (typeof agent !== "object" || agent === null) return [];
  const session = (agent as Record<string, unknown>).session;
  if (typeof session !== "object" || session === null) return [];
  const fields = session as Record<string, unknown>;
  const sources: Record<string, unknown>[] = [];
  for (const candidate of [fields.meta, fields.header]) {
    if (typeof candidate === "object" && candidate !== null) {
      sources.push(candidate as Record<string, unknown>);
    }
  }
  return sources;
}

export function resolveDshAgentKeys(agent: unknown): string[] {
  const keys: string[] = [];
  const records = sessionRecords(agent);
  for (const source of records) {
    const preset = source.agentPreset;
    if (typeof preset === "string" && preset !== "") {
      keys.push(preset);
      break;
    }
  }
  let subagent = false;
  if (typeof agent === "object" && agent !== null) {
    const parent = (agent as Record<string, unknown>).parentAgent;
    if (typeof parent === "object" && parent !== null) {
      subagent = true;
    }
  }
  for (const source of records) {
    if (source.origin === "subagent") {
      subagent = true;
    }
    if (typeof source.parentSession === "string" && source.parentSession !== "") {
      subagent = true;
    }
  }
  keys.push(subagent ? DSH_SUBAGENT_KEY : DSH_MAIN_AGENT_KEY);
  return keys;
}
