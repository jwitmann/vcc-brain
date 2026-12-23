import { isRecord } from "@jwitmann/vcc-brain-core/utils";
import type { Context } from "@opencode/plugin/promise/plugin";

// External compaction-engine detection. One compaction provider owns a
// session: when another engine is active, Brain stands its compaction prompt
// shaping and anchor tool down instead of running a second compaction stack.
//
// Detection uses declared engine identity and registered tool names only,
// never local directory names or filesystem paths:
// - exact plugin id `opencode-vcc-compaction` (exported by the engine under any
//   checkout folder name),
// - exact package source target `opencode-vcc-compaction` (with optional
//   `@...` version or dist-tag suffix, for npm plugins whose `id` is omitted),
// - exact foreign recall tool names (`vcc_recall` / `vcc_search` and hyphenated
//   `vcc-recall` / `vcc-search` tool names).
// Local folder names are never supported identifiers. Unknown engines resolve to null.

// Recall/search tool names registered by the observed external engine.
// Ours are `vcc-brain-*`, so these never collide with our own surface.
// Hyphen names are the engine's slash commands (kept for hosts that merge
// command and tool listings); underscore names are its model tools and the
// live `tool.list()` signal since engine commit 3760dc9.
const EXTERNAL_RECALL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "vcc-recall",
  "vcc-search",
  "vcc_recall",
  "vcc_search",
]);

const EXTERNAL_ENGINE_PLUGIN_ID = "opencode-vcc-compaction";

function isExternalEnginePackageTarget(target: string): boolean {
  return target === EXTERNAL_ENGINE_PLUGIN_ID || target.startsWith(`${EXTERNAL_ENGINE_PLUGIN_ID}@`);
}

export type ExternalProviderSignal = {
  readonly kind: "plugin" | "tool";
  readonly detail: string;
};

// Pure detection over plugin and tool listings. Unrecognized shapes resolve
// to null (no engine), never throw.
export function detectExternalCompactionProvider(
  plugins: readonly unknown[],
  tools: readonly unknown[],
): ExternalProviderSignal | null {
  const toolList = Array.isArray(tools) ? tools : [];
  for (const tool of toolList) {
    if (
      isRecord(tool)
      && typeof tool.name === "string"
      && EXTERNAL_RECALL_TOOL_NAMES.has(tool.name)
    ) {
      return { kind: "tool", detail: `external compaction tool "${tool.name}" is registered` };
    }
  }
  const pluginList = Array.isArray(plugins) ? plugins : [];
  for (const plugin of pluginList) {
    if (!isRecord(plugin)) continue;
    // A configured but failed plugin never loaded its hooks or tools, so it
    // cannot own compaction: only an active (or unstatused) entry counts.
    if (isRecord(plugin.state) && plugin.state.status === "failed") continue;
    if (plugin.id === EXTERNAL_ENGINE_PLUGIN_ID) {
      return {
        kind: "plugin",
        detail: `external compaction plugin "${EXTERNAL_ENGINE_PLUGIN_ID}" is active`,
      };
    }
    const source = plugin.source;
    if (
      isRecord(source)
      && source.type === "package"
      && typeof source.target === "string"
      && isExternalEnginePackageTarget(source.target)
    ) {
      return {
        kind: "plugin",
        detail: `external compaction package "${source.target}" is active`,
      };
    }
  }
  return null;
}

// Query the host for an external compaction engine. Best-effort: any
// failure (or missing list APIs in older hosts/mocks) resolves to null so
// setup never fails on detection. Note the load-order limit: only plugins
// and tools registered before our setup are visible here; the deferred
// session-activity re-check covers engines that load after us.
export async function findExternalCompactionProvider(
  context: Context,
): Promise<ExternalProviderSignal | null> {
  try {
    const pluginList =
      typeof context.plugin?.list === "function" ? await context.plugin.list() : null;
    const toolList = typeof context.tool?.list === "function" ? await context.tool.list() : null;
    const plugins = isRecord(pluginList) && Array.isArray(pluginList.data) ? pluginList.data : [];
    const tools = Array.isArray(toolList) ? toolList : [];
    return detectExternalCompactionProvider(plugins, tools);
  } catch {
    return null;
  }
}
