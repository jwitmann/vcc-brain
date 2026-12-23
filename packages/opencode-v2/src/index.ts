import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { TriggerKind } from "@jwitmann/vcc-brain-core/context/triggers";
import {
  loadMemorySnapshot,
  type MemoryStatusSnapshot,
} from "@jwitmann/vcc-brain-core/memory/load";
import { resolveStateDirectory } from "@jwitmann/vcc-brain-core/memory/roots";
import { scrubGuidanceText } from "@jwitmann/vcc-brain-core/redact";
import { DEFAULT_REDACT_POLICY } from "@jwitmann/vcc-brain-core/redact/policy";
import { Plugin } from "@opencode/plugin";
import packageJson from "../package.json" with { type: "json" };
import { DEFAULT_AGENTS_CONFIG, parseAgentsConfig, resolveAgentPolicy } from "./agent-config.ts";
import { maybeAppendBrainUpdateReminder } from "./brain-updates.ts";
import { DEFAULT_BRAIN_UPDATES_CONFIG, parseBrainUpdatesConfig } from "./brain-updates-config.ts";
import { registerCommands } from "./commands.ts";
import { DEFAULT_BRAIN_PATHS, registerCompactionHook } from "./compaction.ts";
import { registerContextHook } from "./context.ts";
import {
  DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  parseContextManagementConfig,
  toRetentionPolicy,
} from "./context-config.ts";
import {
  registerCompletionTrigger,
  registerStepTracking,
  requestSessionCompaction,
} from "./events.ts";
import { guidanceForAgent, resolveAgentGuidance } from "./guidance.ts";
import { pluginId } from "./id.ts";
import {
  type PartitionStatus,
  VccBrainNotifications,
  type VccBrainStatus,
  type VccBrainToast,
} from "./notifications.ts";
import { evictPreambleCache, loadPreamble } from "./preamble.ts";
import { resolveProjectConfig } from "./project-config.ts";
import { findExternalCompactionProvider } from "./provider-detect.ts";
import { parseRedactConfig } from "./redact-config.ts";
import { refreshPreambleContent } from "./refresh.ts";
import { DEFAULT_PREAMBLE_REFRESH_CONFIG, parsePreambleRefreshConfig } from "./refresh-config.ts";
import { type ReceiptFailureKind, sharedContextRuntime } from "./runtime.ts";
import {
  registerAnchorTool,
  registerPruneTool,
  registerReadOmittedTool,
  registerRecallSessionTool,
  registerSearchSessionsTool,
  SHAPING_TOOL_NAMES,
} from "./tool.ts";

// Live setup generation. A teardown/reload without disposal leaves the old
// event loop and old hook closures alive; they capture their own generation
// and no-op once superseded, so only the current setup enforces. The runtime
// itself is shared across generations (see sharedContextRuntime) so dedup
// survives reloads.
let setupGeneration = 0;

const VccBrainPlugin = Plugin.define({
  id: pluginId,
  async setup(context) {
    const generation = ++setupGeneration;
    const isCurrent = () => generation === setupGeneration;
    const cache = new Map<string, ReturnType<typeof loadPreamble>>();
    const recoveryNotices = new Set<string>();
    const refreshNotices = new Set<string>();
    let status: Promise<VccBrainStatus> | null = null;
    const notifications = await context.rpc.register(VccBrainNotifications, {
      status: async input => {
        const refresh =
          input !== null
          && typeof input === "object"
          && "refresh" in input
          && input.refresh === true;
        if (status === null || refresh) {
          status = loadStatus(context.location.directory);
        }
        return status;
      },
    });
    const showToast = (toast: VccBrainToast) => notifications.events.emit("toast", toast);
    // Preamble refresh is opt-in and off by default, like context
    // management. Parsed up front so the preamble hook below can use it.
    const refreshParsed = parsePreambleRefreshConfig(context.options);
    if (!refreshParsed.ok) {
      await showToast({
        title: "VCC Brain Error",
        message: refreshParsed.error.message,
        variant: "error",
      }).catch(() => undefined);
    }
    const refreshConfig = refreshParsed.ok ? refreshParsed.value : DEFAULT_PREAMBLE_REFRESH_CONFIG;
    // Brain updates are opt-in and off by default, like the other operator
    // features. Parsed up front so the preamble hook below can use it.
    const brainUpdatesParsed = parseBrainUpdatesConfig(context.options);
    if (!brainUpdatesParsed.ok) {
      await showToast({
        title: "VCC Brain Error",
        message: brainUpdatesParsed.error.message,
        variant: "error",
      }).catch(() => undefined);
    }
    const brainUpdatesConfig = brainUpdatesParsed.ok
      ? brainUpdatesParsed.value
      : DEFAULT_BRAIN_UPDATES_CONFIG;
    // Runtime redaction is on by default (render-time only, non-destructive):
    // absent block means the default policy. Parsed here so the preamble,
    // refresh, fingerprint, and tool boundaries below all scrub through one
    // resolved policy.
    const redactParsed = parseRedactConfig(context.options);
    if (!redactParsed.ok) {
      await showToast({
        title: "VCC Brain Error",
        message: redactParsed.error.message,
        variant: "error",
      }).catch(() => undefined);
    }
    const redactBase = redactParsed.ok ? redactParsed.value : DEFAULT_REDACT_POLICY;
    // Per-agent preamble overrides: which agents receive the memory
    // context and the brain-update maintenance reminder at all, plus
    // agent-specific guidance. Parsed up front so the preamble hook below
    // can resolve per agent; absent block means the default policy for
    // every agent.
    const agentPoliciesParsed = parseAgentsConfig(context.options, undefined);
    if (!agentPoliciesParsed.ok) {
      await showToast({
        title: "VCC Brain Error",
        message: agentPoliciesParsed.error.message,
        variant: "error",
      }).catch(() => undefined);
    }
    const agentPolicies = agentPoliciesParsed.ok
      ? agentPoliciesParsed.value
      : DEFAULT_AGENTS_CONFIG;
    // Context management is opt-in and off by default; vanilla VCC Brain
    // behavior is unchanged when disabled. Parsed up front so the hook
    // and event registration below can split enforcement from
    // refresh-only tracking.
    const parsed = parseContextManagementConfig(context.options);
    if (!parsed.ok) {
      await showToast({
        title: "VCC Brain Error",
        message: parsed.error.message,
        variant: "error",
      }).catch(() => undefined);
    }
    const contextManagementBase = parsed.ok ? parsed.value : DEFAULT_CONTEXT_MANAGEMENT_CONFIG;
    // Per-project override: `<project>/.vcc-brain/config.json` (legacy
    // `.operator/config.json` also checked) merges over
    // the opencode.json config (setup-time: one setup per project
    // directory). Same block and key names without the `operator` wrapper;
    // present fields win, absent file or blocks inherit opencode.json.
    const projectOverride = await resolveProjectConfig(context.location.directory, {
      contextManagement: contextManagementBase,
      brainUpdates: brainUpdatesConfig,
      preambleRefresh: refreshConfig,
      redact: redactBase,
      agents: agentPolicies,
    });
    for (const warning of projectOverride.warnings) {
      await showToast({
        title: "VCC Brain Error",
        message: `VCC Brain project config (.vcc-brain/config.json): ${warning}`,
        variant: "error",
      }).catch(() => undefined);
    }
    const effectiveRefreshConfig = projectOverride.config.preambleRefresh;
    const effectiveBrainUpdatesConfig = projectOverride.config.brainUpdates;
    const effectiveContextManagement = projectOverride.config.contextManagement;
    const effectiveRedactPolicy = projectOverride.config.redact;
    const effectiveAgents = projectOverride.config.agents;
    // Agent-specific guidance text, resolved once per setup against the
    // session project directory. Failures warn and drop the affected
    // guidance; the switches stay intact.
    const agentGuidanceTexts = await resolveAgentGuidance(
      effectiveAgents,
      context.location.directory,
      message => {
        void showToast({ title: "VCC Brain Config", message, variant: "warning" }).catch(
          () => undefined,
        );
      },
    );
    const contextManagementEnabled = parsed.ok && effectiveContextManagement.enabled;
    // One compaction provider per session: an already-loaded external
    // engine owns compaction and checkpoint recall. Brain yields its
    // compaction hook prompt shaping and vcc-brain-anchor. Trim, omission
    // recovery (read_omitted/prune), compactOnComplete requests, cross-session
    // recall, preamble, refresh, and brain updates stay on. Engines that load
    // after us are caught by the deferred re-check on first session activity
    // below. Detection alone governs ownership: there is no mode key, and a
    // stale `mode` key in a config is an unknown key and is ignored.
    // Deferred stand-down cell: flipped when a late-loading external
    // engine is found on first session activity, or at setup when one is
    // already listed. Enforcement hooks gate on isActive (generation
    // staleness AND stand-down) for the compaction hook; context trim,
    // compactOnComplete task-complete requests, and completion gating use
    // generation staleness only.
    const standDown = { stoodDown: false };
    const isActive = () => isCurrent() && !standDown.stoodDown;
    const isShapingActive = () => !standDown.stoodDown;
    if (contextManagementEnabled) {
      const external = await findExternalCompactionProvider(context);
      if (external !== null) {
        standDown.stoodDown = true;
        await showToast({
          title: "VCC Brain",
          message:
            `External compaction engine detected (${external.detail}); VCC Brain yields compaction to it — `
            + "trim, compactOnComplete requests, read_omitted/prune, cross-session recall, preamble, refresh, and brain updates stay on.",
          variant: "warning",
        }).catch(() => undefined);
      }
    }
    let providerRecheckDone = false;
    const maybeStandDownForExternalProvider = async (): Promise<void> => {
      if (!contextManagementEnabled || providerRecheckDone || !isCurrent()) {
        return;
      }
      providerRecheckDone = true;
      const hit = await findExternalCompactionProvider(context);
      if (hit === null || !isCurrent()) return;
      standDown.stoodDown = true;
      try {
        await context.tool.transform(editor => {
          for (const name of SHAPING_TOOL_NAMES) editor.remove(name);
        });
      } catch {
        // Best-effort: enforcement below already stopped shaping; leftover
        // tool registrations are a cosmetic remainder, never fatal.
      }
      await showToast({
        title: "VCC Brain",
        message:
          `External compaction engine detected (${hit.detail}); VCC Brain yields compaction to it — `
          + "trim, compactOnComplete requests, read_omitted/prune, cross-session recall, preamble, refresh, and brain updates stay on.",
        variant: "warning",
      }).catch(() => undefined);
    };
    await registerCommands(context);
    // Brain availability per session, from preamble loads. Context management
    // gates on it: the feature stays off without the Brain.
    const brainAvailable = new Map<string, boolean>();
    await context.session.hook("context", async event => {
      if (!isCurrent()) {
        return;
      }
      await maybeStandDownForExternalProvider();
      if (!isCurrent()) {
        return;
      }
      const result = await loadPreamble({
        sessionID: event.sessionID,
        projectDirectory: context.location.directory,
        homeDirectory: homedir(),
        stateDirectory: resolveStateDirectory(homedir()),
        redactPolicy: effectiveRedactPolicy,
        cache,
      });
      brainAvailable.set(
        event.sessionID,
        result.ok ? result.value.loaded && result.value.initialized : false,
      );
      if (!result.ok) {
        const cause = result.error.cause instanceof Error ? ` ${result.error.cause.message}` : "";
        await showToast({
          title: "VCC Brain Error",
          message: `${result.error.message}${cause}`,
          variant: "error",
        }).catch(() => undefined);
        throw new Error(result.error.message, { cause: result.error.cause });
      }
      if (!result.value.loaded && !recoveryNotices.has(event.sessionID)) {
        recoveryNotices.add(event.sessionID);
        await showToast({
          title: "VCC Brain Error",
          message: "VCC Brain memory failed to load. The agent is attempting to recover.",
          variant: "error",
        }).catch(() => undefined);
      }
      const policy = resolveAgentPolicy(effectiveAgents, event.agent);
      // Guidance enters the turn verbatim (briefs, inline config): scrub
      // the fragment through the effective policy. A detector failure drops
      // the fragment, never the turn.
      const guidanceText = scrubGuidanceText(
        guidanceForAgent(agentGuidanceTexts, event.agent),
        effectiveRedactPolicy,
      );
      if (!policy.memoryContext && guidanceText === "") {
        // The agent opted out of memory context for this session and has
        // no guidance of its own: nothing to inject.
        return;
      }
      let content = policy.memoryContext ? result.value.content : "";
      if (policy.memoryContext && effectiveRefreshConfig.enabled) {
        content = await refreshPreambleContent(
          {
            config: effectiveRefreshConfig,
            redactPolicy: effectiveRedactPolicy,
            stateDirectory: resolveStateDirectory(homedir()),
            isBrainAvailable: sessionID => brainAvailable.get(sessionID) === true,
            isCurrent,
            reportFailure: () => {
              void showToast({
                title: "VCC Brain Error",
                message: "VCC Brain preamble refresh failed. Continuing with the session preamble.",
                variant: "error",
              }).catch(() => undefined);
            },
            failureNotices: refreshNotices,
          },
          sharedContextRuntime(),
          event.sessionID,
          context.location.directory,
          homedir(),
          cache,
          event.messages,
          content,
        );
      }
      if (policy.memoryContext && policy.maintenance) {
        content = await maybeAppendBrainUpdateReminder(
          {
            config: effectiveBrainUpdatesConfig,
            redactPolicy: effectiveRedactPolicy,
            projectDirectory: context.location.directory,
            homeDirectory: homedir(),
            stateDirectory: resolveStateDirectory(homedir()),
            isBrainAvailable: sessionID => brainAvailable.get(sessionID) === true,
            isCurrent,
          },
          sharedContextRuntime(),
          event.sessionID,
          event.messages,
          content,
        );
      }
      if (guidanceText !== "") {
        content = content === "" ? guidanceText : `${content}\n\n${guidanceText}`;
      }
      event.system.push({ type: "text", text: content });
    });

    // Step tracking runs whenever either feature is on: it records step
    // tokens for cache-coldness checks and, with context management,
    // calibrates the estimator against outbound local size.
    // Enforcement (trim, compaction requests, tool registration) stays
    // behind the context-management switch.
    if (parsed.ok && (contextManagementEnabled || effectiveRefreshConfig.enabled)) {
      const config = effectiveContextManagement;
      const stateDirectory = resolveStateDirectory(homedir());
      // Shared across reloads so trigger dedup survives a teardown/setup
      // cycle; a requested-but-not-yet-executed compaction must still
      // suppress the next terminal signal after reload.
      const runtime = sharedContextRuntime();
      // The preamble hook above must stay registered first: it populates
      // brainAvailable, which these hooks read through isBrainAvailable.
      // Unknown sessions default to unavailable (fail closed).
      const isBrainAvailable = (sessionID: string) => brainAvailable.get(sessionID) === true;
      const reportReceiptFailure = async (sessionID: string | null, kind: ReceiptFailureKind) => {
        if (!isCurrent()) {
          return;
        }
        const message =
          kind === "event-stream"
            ? "VCC Brain event stream failed twice; completion triggering stopped for this process."
            : kind === "cache-step"
              ? `VCC Brain cache-step telemetry write failed for session ${sessionID}. Context decisions are unaffected.`
              : `VCC Brain context log write failed (${kind}) for session ${sessionID}. Reductions continue but are unaudited for this session.`;
        await showToast({
          title: "VCC Brain Error",
          message,
          variant: "error",
        }).catch(() => undefined);
      };
      const controller = new AbortController();
      if (contextManagementEnabled) {
        // No mode branch: foreign-engine detection alone governs seam
        // ownership. Stand-down yields compaction prompt shaping and
        // pressure scheduling (ratio/hard-cap requests and vcc-brain-anchor);
        // TRIM and compactOnComplete (task-complete) requests keep running so
        // a present-but-idle engine never leaves the session unbounded.
        const requestCompaction = (sessionID: string, cause: TriggerKind): boolean => {
          if (!isCurrent()) {
            return false;
          }
          if (!forwardCompactionRequest(isShapingActive(), cause)) {
            return false;
          }
          return requestSessionCompaction(context, runtime, sessionID, cause);
        };
        const deps = {
          config,
          stateDirectory,
          requestCompaction,
          isBrainAvailable,
          reportReceiptFailure,
          isCurrent,
        };
        registerContextHook(context, deps, runtime);
        registerCompactionHook(
          context,
          {
            config,
            redactPolicy: effectiveRedactPolicy,
            stateDirectory,
            brainPaths: DEFAULT_BRAIN_PATHS,
            isBrainAvailable,
            reportReceiptFailure,
            refreshEnabled: effectiveRefreshConfig.enabled,
            isCurrent: isActive,
            onAnchorWritten: sessionID => {
              evictPreambleCache(cache, sessionID);
            },
          },
          runtime,
        );
        registerCompletionTrigger(context, deps, runtime, { signal: controller.signal });
        await registerReadOmittedTool(context, {
          stateDirectory,
          redactPolicy: effectiveRedactPolicy,
        });
        await registerPruneTool(context, {
          stateDirectory,
          redactPolicy: effectiveRedactPolicy,
          retentionPolicy: toRetentionPolicy(config),
        });
        if (isShapingActive()) {
          await registerAnchorTool(context, {
            stateDirectory,
            runtime,
            redactPolicy: effectiveRedactPolicy,
          });
        }
        await registerSearchSessionsTool(context, {
          projectDirectory: context.location.directory,
          redactPolicy: effectiveRedactPolicy,
        });
        await registerRecallSessionTool(context, {
          projectDirectory: context.location.directory,
          redactPolicy: effectiveRedactPolicy,
        });
      } else {
        // Refresh-only telemetry: step token records and scale-1 estimates, no triggers.
        registerStepTracking(
          context,
          { isBrainAvailable, isCurrent, reportReceiptFailure },
          runtime,
          {
            signal: controller.signal,
          },
        );
      }
      // Tearing down stops the event loop and marks this generation stale so
      // surviving closures no-op. Only bump the generation when still
      // current: a newer setup may already have superseded this one.
      return () => {
        controller.abort();
        if (isCurrent()) {
          setupGeneration++;
        }
      };
    }
  },
});

export default VccBrainPlugin;

// Forwarding rule for compaction requests while an external engine owns
// shaping: the owning engine schedules pressure compactions, so ours are
// dropped; task-complete relief stays ours. Exported for tests.
export function forwardCompactionRequest(shapingActive: boolean, cause: TriggerKind): boolean {
  return shapingActive || cause === "task-complete";
}

async function loadStatus(projectDirectory: string): Promise<VccBrainStatus> {
  const snapshot = await loadMemorySnapshot(projectDirectory, homedir(), false);
  return {
    detail: installationDetail(import.meta.url),
    user: partitionStatus(snapshot.user),
    private: partitionStatus(snapshot.private),
    shared: partitionStatus(snapshot.shared),
  };
}

function partitionStatus(
  partition: MemoryStatusSnapshot[keyof MemoryStatusSnapshot],
): PartitionStatus {
  if (!partition.ok) return "error";
  return partition.value.exists ? "loaded" : "uninitialized";
}

function installationDetail(moduleUrl: string): string {
  const packageDirectory = dirname(dirname(fileURLToPath(moduleUrl)));
  return packageDirectory.includes(
    `${process.platform === "win32" ? "\\" : "/"}node_modules${process.platform === "win32" ? "\\" : "/"}`,
  )
    ? `v${packageJson.version}`
    : "Local Build";
}
