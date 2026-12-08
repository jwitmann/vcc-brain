import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { failure, isRecord, isStringArray, success, type Result } from "./utils.ts";

// Per-agent preamble override: which agents receive the memory context and
// the brain-update maintenance reminder, plus optional agent-specific
// guidance (inline text and file references). This is the shared contract
// behind every adapter's `agents` block: one shape, one parser, one
// resolution rule, so an override written in the shared per-project
// `.vcc-brain/config.json` means the same thing everywhere.
//
// Resolution takes an ordered key list and returns the first hit, else the
// `default` entry when present, else the permissive built-in default. Each
// adapter resolves its own keys from its harness identity: OpenCode passes
// its agent ID; harnesses without named agents pass their own class keys
// (documented per adapter). Absent block or no match means the default
// policy, so unconfigured behavior is identical to no override at all.
// With memory context off, the agent receives no memory content and no
// load-failure diagnostic either: there is nothing it was going to use, so
// there is nothing to report.

// Reserved policy key: applies to every agent without its own entry.
export const DEFAULT_POLICY_KEY = "default";

// Upper bound on resolved per-agent guidance (file contents plus inline
// text combined), so a shared config cannot silently eat the context
// window through a path the reviewer never opened.
export const MAX_AGENT_GUIDANCE_CHARS = 8000;

export type AgentPolicy = {
  readonly memoryContext: boolean;
  readonly maintenance: boolean;
  readonly guidance: readonly string[];
  readonly guidanceFiles: readonly string[];
};

export const DEFAULT_AGENT_POLICY: AgentPolicy = {
  memoryContext: true,
  maintenance: true,
  guidance: [],
  guidanceFiles: [],
};

export type AgentPolicyMap = ReadonlyMap<string, AgentPolicy>;

export type AgentPolicyError = {
  readonly message: string;
};

function readPolicyBoolean(
  path: string,
  block: Record<string, unknown>,
  key: string,
  fallback: boolean,
): Result<boolean, AgentPolicyError> {
  const value = block[key];
  if (value === undefined) return success(fallback);
  if (typeof value !== "boolean") {
    return failure({ message: `The "${path}.${key}" option must be a boolean.` });
  }
  return success(value);
}

function readGuidanceText(
  path: string,
  block: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
): Result<readonly string[], AgentPolicyError> {
  const value = block[key];
  if (value === undefined) return success(fallback);
  const entries = typeof value === "string" ? [value] : value;
  if (!isStringArray(entries)) {
    return failure({
      message: `The "${path}.${key}" option must be a string or an array of strings.`,
    });
  }
  return success([...entries]);
}

function readGuidanceFiles(
  path: string,
  block: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
): Result<readonly string[], AgentPolicyError> {
  const value = block[key];
  if (value === undefined) return success(fallback);
  const entries = typeof value === "string" ? [value] : value;
  if (!isStringArray(entries) || entries.some(entry => entry.length === 0)) {
    return failure({
      message: `The "${path}.${key}" option must be a non-empty string or an array of non-empty strings.`,
    });
  }
  return success([...entries]);
}

function parseAgentPolicyEntry(
  path: string,
  name: string,
  value: unknown,
  fallback: AgentPolicy,
): Result<AgentPolicy, AgentPolicyError> {
  const entryPath = `${path}."${name}"`;
  if (!isRecord(value)) {
    return failure({ message: `The ${entryPath} entry must be an object.` });
  }
  const memoryContext = readPolicyBoolean(
    entryPath,
    value,
    "memoryContext",
    fallback.memoryContext,
  );
  if (!memoryContext.ok) return memoryContext;
  const maintenance = readPolicyBoolean(entryPath, value, "maintenance", fallback.maintenance);
  if (!maintenance.ok) return maintenance;
  const guidance = readGuidanceText(entryPath, value, "guidance", fallback.guidance);
  if (!guidance.ok) return guidance;
  const guidanceFiles = readGuidanceFiles(
    entryPath,
    value,
    "guidanceFiles",
    fallback.guidanceFiles,
  );
  if (!guidanceFiles.ok) return guidanceFiles;
  const policy: AgentPolicy = {
    memoryContext: memoryContext.value,
    maintenance: maintenance.value,
    guidance: guidance.value,
    guidanceFiles: guidanceFiles.value,
  };
  const inlineChars = policy.guidance.filter(part => part.length > 0).join("\n\n").length;
  if (inlineChars > MAX_AGENT_GUIDANCE_CHARS) {
    return failure({
      message: `The ${entryPath} inline guidance exceeds ${MAX_AGENT_GUIDANCE_CHARS} characters.`,
    });
  }
  return success(policy);
}

export function parseAgentPolicyMap(
  block: unknown,
  base: AgentPolicyMap | undefined,
): Result<AgentPolicyMap, AgentPolicyError> {
  const prior: AgentPolicyMap = base ?? new Map();
  if (block === null || block === undefined) return success(new Map(prior));
  if (!isRecord(block)) {
    return failure({ message: 'The "agents" block must be an object.' });
  }
  const policies = new Map<string, AgentPolicy>(prior);
  for (const [name, value] of Object.entries(block)) {
    const parsed = parseAgentPolicyEntry(
      "agents",
      name,
      value,
      prior.get(name) ?? DEFAULT_AGENT_POLICY,
    );
    if (!parsed.ok) return parsed;
    policies.set(name, parsed.value);
  }
  return success(policies);
}

export function resolveAgentPolicy(policies: AgentPolicyMap, keys: readonly string[]): AgentPolicy {
  for (const key of keys) {
    const match = policies.get(key);
    if (match !== undefined) return match;
  }
  return policies.get(DEFAULT_POLICY_KEY) ?? DEFAULT_AGENT_POLICY;
}

// Resolves one policy's guidance against the session project directory
// (agent briefs are project artifacts, like `.vcc-brain/` itself); absolute
// paths pass through. Inline guidance appends after file contents. A file
// that cannot be read warns once per path and drops just the file; an
// over-budget combination warns and drops to empty. The entry's switches
// stay intact either way, so one bad path cannot nuke the agent's policy.
export async function resolveAgentGuidanceText(
  policy: AgentPolicy,
  projectDirectory: string,
  warned: Set<string>,
  warn: (message: string) => void,
): Promise<string> {
  if (policy.guidanceFiles.length === 0 && policy.guidance.length === 0) {
    return "";
  }
  const contents: string[] = [];
  for (const file of policy.guidanceFiles) {
    const resolved = resolve(projectDirectory, file);
    try {
      contents.push(await readFile(resolved, "utf8"));
    } catch (cause) {
      if (!warned.has(resolved)) {
        warned.add(resolved);
        const detail = cause instanceof Error ? cause.message : String(cause);
        warn(`VCC Brain agents guidance: cannot read "${file}": ${detail}.`);
      }
    }
  }
  const combined = combineAgentGuidance(contents, policy.guidance);
  if (!combined.ok) {
    warn(`VCC Brain agents guidance: ${combined.error.message}.`);
    return "";
  }
  return combined.value === "" ? "" : agentGuidanceSection(combined.value);
}

// Resolves one per-project config field: an unreadable block inherits the
// base (the caller already warned), an absent or present block parses over
// it with warn-and-keep fallback. Shared by every adapter's project merge
// so field resolution is one implementation.
export function resolveProjectField<T>(
  block: Result<Record<string, unknown> | null, { readonly message: string }>,
  base: T,
  parse: (
    block: Record<string, unknown> | null,
    base: T,
  ) => Result<T, { readonly message: string }>,
  warnings: string[],
): T {
  if (!block.ok) {
    return base;
  }
  const parsed = parse(block.value, base);
  if (!parsed.ok) {
    warnings.push(parsed.error.message);
    return base;
  }
  return parsed.value;
}

// Presentation wrapper for resolved per-agent guidance. The tag is part of
// the shared contract so every adapter marks project guidance the same way,
// distinguishable from Brain memory in the composed preamble.
export function agentGuidanceSection(text: string): string {
  return `<vcc-brain-agent-guidance>\n${text}\n</vcc-brain-agent-guidance>`;
}

// Combines resolved guidance file contents (in listed order) with inline
// guidance (which gets the final word as the most local override), dropping
// empty parts. Adapters read the files with their own IO and error idiom,
// then pass the contents here so the budget applies to the resolved total.
export function combineAgentGuidance(
  fileContents: readonly string[],
  inline: readonly string[],
): Result<string, AgentPolicyError> {
  const text = [...fileContents, ...inline].filter(part => part.length > 0).join("\n\n");
  if (text.length > MAX_AGENT_GUIDANCE_CHARS) {
    return failure({
      message: `The resolved agent guidance exceeds ${MAX_AGENT_GUIDANCE_CHARS} characters.`,
    });
  }
  return success(text);
}
