import { readFile } from "node:fs/promises";

import { projectConfigPaths } from "@jwitmann/vcc-brain-core/memory/roots";

import { resolveProjectField } from "@jwitmann/vcc-brain-core/agent-policy";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";

import { parseAgentsBlock, type AgentPreamblePolicyMap } from "./agent-config.ts";
import { parseBrainUpdatesBlock, type BrainUpdatesConfig } from "./brain-updates-config.ts";
import { parseContextManagementBlock, type ContextManagementConfig } from "./context-config.ts";
import { parseRedactBlock, type RedactPolicy } from "./redact-config.ts";
import { parsePreambleRefreshBlock, type PreambleRefreshConfig } from "./refresh-config.ts";
import { failure, success, type Result } from "./utils.ts";

// Optional per-project override: `<project>/.vcc-brain/config.json` (legacy
// `<project>/.operator/config.json` also checked — see projectConfigPaths),
// same block and key names as the `operator` blocks in opencode.json (without
// the `operator` wrapper). Present fields merge over the already parsed
// opencode.json config; absent file or absent blocks inherit it.
//
// Precedence, lowest first: defaults < opencode.json (global, then project)
// < `.vcc-brain/config.json` (legacy `.operator/config.json` also checked).
// Per-block fallback: an invalid block warns and
// keeps the opencode.json block while valid sibling blocks still merge; a
// non-object root or unparsable content warns and keeps everything.
// Resolution is setup-time (one setup per project directory); absent or
// unreadable files fall back silently.

export type ProjectFileConfigs = {
  readonly contextManagement: ContextManagementConfig;
  readonly brainUpdates: BrainUpdatesConfig;
  readonly preambleRefresh: PreambleRefreshConfig;
  readonly redact: RedactPolicy;
  readonly agents: AgentPreamblePolicyMap;
};

export type ProjectConfigOutcome = {
  readonly config: ProjectFileConfigs;
  readonly warnings: readonly string[];
};

export async function resolveProjectConfig(
  projectDirectory: string,
  base: ProjectFileConfigs,
): Promise<ProjectConfigOutcome> {
  for (const candidate of projectConfigPaths(projectDirectory)) {
    try {
      const text = await readFile(candidate, "utf8");
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return { config: base, warnings: ["the project config is not valid JSON"] };
      }
      return parseProjectConfig(raw, base);
    } catch {
      // Unreadable candidate: try the next one, else fall back silently.
    }
  }
  return { config: base, warnings: [] };
}

// Exported for tests. Unknown keys are ignored, as in the options parser.
export function parseProjectConfig(raw: unknown, base: ProjectFileConfigs): ProjectConfigOutcome {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { config: base, warnings: ["the project config must be an object"] };
  }
  const input = raw as Record<string, unknown>;
  const warnings: string[] = [];
  const contextBlock = readProjectBlock(input, "contextManagement");
  const brainBlock = readProjectBlock(input, "brainUpdates");
  const refreshBlock = readProjectBlock(input, "preambleRefresh");
  const redactBlock = readProjectBlock(input, "redact");
  const agentsBlock = readProjectBlock(input, "agents");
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
  const redact = resolveProjectField(redactBlock, base.redact, parseRedactBlock, warnings);
  const agents = resolveProjectField(agentsBlock, base.agents, parseAgentsBlock, warnings);
  return {
    config: { contextManagement, brainUpdates, preambleRefresh, redact, agents },
    warnings,
  };
}

type BlockError = { readonly message: string };

function readProjectBlock(
  input: Record<string, unknown>,
  key: string,
): Result<Record<string, unknown> | null, BlockError> {
  const section = input[key];
  if (section === null || section === undefined) return success(null);
  if (typeof section !== "object" || Array.isArray(section)) {
    return failure({ message: `The project config "${key}" option must be an object.` });
  }
  return success(section as Record<string, unknown>);
}
