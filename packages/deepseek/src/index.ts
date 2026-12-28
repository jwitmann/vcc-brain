import { homedir } from "node:os";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
  resolveAgentGuidanceText,
  resolveAgentPolicy,
} from "@jwitmann/vcc-brain-core/agent-policy";
import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots, resolveStateDirectory } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderPreamble } from "@jwitmann/vcc-brain-core/preamble";
import { fingerprintPreamble } from "@jwitmann/vcc-brain-core/preamble-refresh";
import { scrubGuidanceText } from "@jwitmann/vcc-brain-core/redact";
import type { RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";
import { DEFAULT_REDACT_POLICY, redactConfigHash } from "@jwitmann/vcc-brain-core/redact/policy";
import { resolveDshAgentKeys } from "./agents.ts";
import { maybeAppendBrainUpdateReminder } from "./brain-updates.ts";
import {
  createDshCacheStepEmitter,
  type DshCacheStepDeps,
  registerDshCacheStepStream,
} from "./cache-step.ts";
import { registerCommands } from "./commands.ts";
import { DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG, parseVccBrainConfig } from "./config.ts";
import { registerSessionObservers, type TokenMeterLike } from "./events.ts";
import {
  type CommandsService,
  type CompactionService,
  registerLoopEnforcement,
  type TaskCompleteCompactionResolution,
} from "./pre-step.ts";
import { cachedProjectConfig, resolveProjectConfig } from "./project-config.ts";
import { isToolResultPrunerLike, type ToolResultPrunerLike } from "./prune.ts";
import { maybeRefreshPreamble } from "./refresh.ts";
import {
  type DshRuntime,
  type ReceiptFailureKind,
  sessionRuntime,
  sharedDshRuntime,
} from "./runtime.ts";
import { DEFAULT_BRAIN_PATHS, registerCompactionShaping } from "./shaping.ts";

/** Cordis plugin name used by DeepSeek Harness diagnostics. */
export const name = "vcc-brain";

/** Service required for asynchronous system-prompt contribution. */
export const inject = ["systemPrompt"];

/** System-prompt section carrying the rendered VCC Brain preamble. */
const VCC_BRAIN_SECTION = "vcc-brain:memory";

/**
 * Placement before the harness identity section (`HARNESS_IDENTITY`, -1000)
 * in the host's central order, preserving the old unshift-first placement.
 * The order is finite because DeepSeek persists the assembled section in the
 * `system/message` source and rejects absent non-JSON values.
 */
const VCC_BRAIN_SECTION_ORDER = -1100;

/**
 * Start the VCC Brain Host plugin for this DeepSeek Harness runtime.
 *
 * @param context - plugin context; `tokenMeter` and `compaction` are read
 * defensively (optional services) so the preamble-only baseline works on
 * profiles without them.
 * @param rawConfig - validated plugin config from the profile patch layer.
 * Every feature defaults OFF; absent config behaves exactly like the
 * preamble-only adapter.
 */
export function apply(context: Context, rawConfig?: unknown): void {
  const parsed = parseVccBrainConfig(rawConfig ?? null);
  if (!parsed.ok) {
    try {
      context.logger?.warn?.(`vcc-brain: ignoring invalid config: ${parsed.error.message}`);
    } catch {
      // Logging must never break plugin startup.
    }
  }
  const config = parsed.ok ? parsed.value : DEFAULT_VCC_BRAIN_DEEPSEEK_CONFIG;

  // Service handles captured from whatever layer exposes them (the joint
  // `["tokenMeter", "compaction"]` inject never fires in the TUI
  // composition — proven live). Declared before any inject registration:
  // inject callbacks can run synchronously when the service already exists.
  const rootServices: {
    meter: TokenMeterLike | null;
    compaction: CompactionService | null;
    commands: CommandsService | null;
    pruner: ToolResultPrunerLike | null;
  } = { meter: null, compaction: null, commands: null, pruner: null };
  context.inject(["commands"], (scoped: Context) => {
    // The `/compact` backend lives in command scope (proven live: manual
    // `/compact` works while agent-scope reads miss everywhere). Capture
    // both the backend and the command dispatch from this same layer: the
    // dispatch is the last-resort enforcement path when the backend stays
    // unreachable from every plugin-visible scope.
    try {
      const service = (scoped as unknown as { compaction?: unknown }).compaction;
      if (isCompactionServiceLike(service)) rootServices.compaction = service;
    } catch {
      // Absent here; per-agent resolution still applies.
    }
    try {
      const commands = (scoped as unknown as { commands?: unknown }).commands;
      if (isCommandsLike(commands)) rootServices.commands = commands;
    } catch {
      // Absent here; the agent-scope read below still applies.
    }
    registerCommands(scoped);
  });

  const stateDirectory = resolveStateDirectory(homedir());
  const runtime: DshRuntime = sharedDshRuntime();
  const brainAvailable = new Map<string, boolean>();
  const isBrainAvailable = (sessionId: string): boolean => brainAvailable.get(sessionId) === true;

  const reportReceiptFailure = (sessionId: string | null, kind: ReceiptFailureKind): void => {
    try {
      context.logger?.warn?.(
        `vcc-brain: context log write failed (${kind}) for session ${sessionId}.`,
      );
    } catch {
      // Never break the hot path for observability.
    }
  };
  const baseDeps = { stateDirectory, isBrainAvailable, reportReceiptFailure };

  const warn = (message: string): void => {
    try {
      context.logger?.warn?.(message);
    } catch {
      // Logging must never break the hot path.
    }
  };
  // Per-project override: `<project>/.vcc-brain/config.json` (legacy
  // `.operator/config.json` also checked) merges over the
  // profile config (absent file = profile). Total: IO failures fall back
  // silently, parse failures warn once per content inside the resolver.
  const resolveEffectiveConfig = (projectDirectory: string) =>
    resolveProjectConfig(projectDirectory, config, warn).catch(() => config);
  // Session cwd map for the synchronous shaping hook, which cannot do IO and
  // reads the mtime cache warmed by the async sites.
  const sessionCwds = new Map<string, string>();

  // Preamble injection with refresh + brain-update nudge. One Brain load per
  // agent render: availability is derived from the same snapshot, never a
  // second load. The per-agent render cache preserves the existing baseline;
  // refresh bypasses it with a genuinely fresh render only when the
  // fingerprint moved under its gates. Brain availability is tracked per
  // session from these loads and gates every other feature (fail closed).
  //
  // A rejected render is never cached: the entry is evicted and the section
  // is skipped with a diagnostic warn, so one transient IO failure cannot
  // permanently kill the section for the agent's lifetime.
  const renders = new WeakMap<Agent, Promise<AgentPreambleRender>>();
  const warnedGuidanceFiles = new Set<string>();
  context.on("system-prompt/assemble", async (assembly, { agent }, next) => {
    if (agent === undefined) return next();

    // Effective config for this session's project: the profile config with
    // the project's `.vcc-brain/config.json` merged over it. One stat when
    // unchanged, re-parse only on content moves. The render kickoff stays
    // synchronous (coalescing relies on it): the policy resolves
    // concurrently with the Brain load and the render awaits both, so the
    // preamble still scrubs through the effective policy. The per-agent
    // render cache keeps the existing staleness semantics (a policy flip
    // re-renders via refresh, like a Brain edit).
    const projectDirectory = readAgentCwd(agent);
    const effectivePromise = resolveEffectiveConfig(projectDirectory);
    const policyPromise = effectivePromise.then(
      effective => effective.redact,
      () => DEFAULT_REDACT_POLICY,
    );

    let rendered: AgentPreambleRender;
    try {
      const pending = renders.get(agent) ?? renderAgentPreamble(agent, policyPromise);
      renders.set(agent, pending);
      rendered = await pending;
      // The per-agent cache is keyed by policy hash (like the opencode-v2
      // cache key): a mid-session flip (preset, allows, enable) re-renders
      // under the new policy instead of serving stale verbatim secrets.
      // The kickoff above stays synchronous so concurrent assembles still
      // coalesce; the policy is resolved by now (concurrent with the
      // render flight), so this comparison costs no extra IO.
      if (rendered.policyHash !== redactConfigHash(await policyPromise)) {
        renders.delete(agent);
        const fresh = await renderAgentPreamble(agent, await policyPromise);
        renders.set(agent, Promise.resolve(fresh));
        rendered = fresh;
      }
    } catch (error) {
      renders.delete(agent);
      try {
        context.logger?.warn?.(
          `vcc-brain: preamble render failed, skipping section: ${String(error).slice(0, 200)}`,
        );
      } catch {
        // Logging must never break prompt assembly.
      }
      return next();
    }
    let text: string;
    const sessionId = readAgentSessionId(agent);

    if (sessionId !== null) {
      brainAvailable.set(sessionId, rendered.available);
      sessionCwds.set(sessionId, projectDirectory);
    }
    const effective = await effectivePromise;

    // Per-agent override: agents without memory context and without
    // resolvable guidance of their own receive nothing; the rest compose
    // context, reminder, and guidance per the resolved policy below.
    // Resolution runs before the gate (mirroring the sibling adapters),
    // so declared-but-unreadable guidance cannot inject an empty section.
    const policy = resolveAgentPolicy(effective.agents, resolveDshAgentKeys(agent));
    const guidance = await resolveAgentGuidanceText(
      policy,
      projectDirectory,
      warnedGuidanceFiles,
      warn,
    );
    if (!policy.memoryContext && guidance === "") {
      return next();
    }
    text = policy.memoryContext ? rendered.text : "";

    // One fingerprint per assemble, shared by the refresh seed below plus
    // both consumers. Without this the cycle pays up to three full
    // fingerprint passes (≈60–80 sequential stats each). `null` means the
    // shared computation failed — both consumers stay idle on it without
    // re-statting. Computed whenever either consumer is enabled (even when
    // the Brain is unavailable) so the refresh baseline seeds exactly as
    // before; the consumers still gate on availability themselves.
    let sharedFingerprint: string | null | undefined;
    if (
      sessionId !== null
      && (effective.preambleRefresh.enabled || effective.brainUpdates.enabled)
    ) {
      const fingerprinted = await fingerprintPreamble(
        projectDirectory,
        homedir(),
        effective.redact,
      ).catch(() => null);
      if (fingerprinted?.ok) {
        sharedFingerprint = fingerprinted.value;
        const entry = sessionRuntime(runtime, sessionId);
        if (entry.preambleFingerprint === null) {
          entry.preambleFingerprint = fingerprinted.value;
        }
      } else {
        sharedFingerprint = null;
      }
    }

    if (policy.memoryContext && effective.preambleRefresh.enabled && sessionId !== null) {
      const outcome = await maybeRefreshPreamble(
        {
          config: effective.preambleRefresh,
          redactPolicy: effective.redact,
          stateDirectory,
          isBrainAvailable,
          reportReceiptFailure,
        },
        runtime,
        sessionId,
        projectDirectory,
        homedir(),
        async () => {
          renders.delete(agent);
          try {
            const fresh = await renderAgentPreamble(agent, effective.redact);
            renders.set(agent, Promise.resolve(fresh));
            if (sessionId !== null) brainAvailable.set(sessionId, fresh.available);
            return { ok: true, content: fresh.text };
          } catch {
            return { ok: false, content: "" };
          }
        },
        sharedFingerprint,
      ).catch((): { refreshed: false; failed: true } => ({ refreshed: false, failed: true }));
      if (outcome.refreshed) text = outcome.content;
    }

    if (
      policy.memoryContext
      && policy.maintenance
      && effective.brainUpdates.enabled
      && sessionId !== null
    ) {
      text = await maybeAppendBrainUpdateReminder(
        {
          config: effective.brainUpdates,
          redactPolicy: effective.redact,
          projectDirectory,
          homeDirectory: homedir(),
          stateDirectory,
          isBrainAvailable,
          reportReceiptFailure,
        },
        runtime,
        sessionId,
        text,
        sharedFingerprint,
      ).catch(() => text);
    }

    // Guidance enters the turn verbatim (briefs, inline config): scrub the
    // fragment through the effective policy. A detector failure drops the
    // fragment, never the turn. Appended last: a refresh above replaces
    // `text` with memory-only content, and the reminder keys off it.
    const scrubbedGuidance = scrubGuidanceText(guidance, effective.redact);
    if (scrubbedGuidance !== "") {
      text = text === "" ? scrubbedGuidance : `${text}\n\n${scrubbedGuidance}`;
    }

    assembly.sections.unshift({
      name: VCC_BRAIN_SECTION,
      order: VCC_BRAIN_SECTION_ORDER,
      text,
      interpolate: false,
    });
    return next();
  });

  // Host-metered features (trigger evaluation, loop-timed enforcement)
  // register unconditionally on the root context: the joint scoped inject
  // `["tokenMeter", "compaction"]` never fires in the TUI composition (proven
  // live — the callback is dead there), while per-agent resolution reaches
  // the meter. Services resolve per session/agent below, so minimal profiles
  // without them keep the preamble-only baseline instead of failing to
  // activate. Direct property access would throw without inject (proven
  // live); the agent-scope `get` is the host-blessed read.
  //
  // Proven live in dsh-tui: `agent.ctx.get("tokenMeter")` is present per
  // agent; preset-mounted compaction engines live in an isolate group
  // (`isolate: { compaction: true }`) so `agent.ctx.get("compaction")` and
  // root scope reads can miss while `/compact` works (command-compact sits
  // inside that group). Services therefore resolve per attempt through:
  // cached agent service, live agent-scope `get("compaction")`, official
  // `agentPresets.serviceFor(agent, "compaction")` (reads services supplied
  // inside the agent's isolated preset group), then root capture — with
  // `/compact` command dispatch as the last resort. Misses leave the stash
  // intact for the next step (self-healing once the backend starts).
  // Brain-initiated `task-complete` uses `taskCompleteCompactionForAgent`
  // instead of the root fallback when a bound preset declares no compaction
  // engine (or its declared compaction isolate group is not ready yet).
  //
  // One record per session: the agent scope for live-read recovery (an
  // agent created before plugin registration never fires `agent/created`
  // under us, so its ctx must be readable at evaluation time, not only at
  // creation time) plus whatever services have resolved so far. Never holds
  // the agent itself — just the scope and service refs. Bounded below with
  // disposal eviction alongside the FIFO cap.
  type AgentServices = {
    ctx: { get: (name: string) => unknown };
    meter?: TokenMeterLike;
    compaction?: CompactionService;
  };
  const agentServices = new Map<string, AgentServices>();
  // Single-service captures at whatever layer exposes them; each fires
  // independently (unlike the dead joint inject). Callback bodies guard
  // their reads: a host scope may invoke without the service present.
  try {
    context.inject(["tokenMeter"], (scoped: Context) => {
      try {
        const meter = (scoped as unknown as { tokenMeter: unknown }).tokenMeter;
        if (isTokenMeterLike(meter)) rootServices.meter = meter;
      } catch {
        // Miss stays null; per-agent resolution still applies.
      }
    });
  } catch {
    // Logging must never break plugin startup.
  }
  try {
    context.inject(["compaction"], (scoped: Context) => {
      try {
        const service = (scoped as unknown as { compaction: unknown }).compaction;
        if (isCompactionServiceLike(service)) rootServices.compaction = service;
      } catch {
        // Miss stays null; per-agent resolution still applies.
      }
    });
  } catch {
    // Logging must never break plugin startup.
  }
  try {
    context.inject(["toolResultPruner"], (scoped: Context) => {
      try {
        const pruner = (scoped as unknown as { toolResultPruner: unknown }).toolResultPruner;
        if (isToolResultPrunerLike(pruner)) rootServices.pruner = pruner;
      } catch {
        // Absent here; per-session resolution still applies.
      }
    });
  } catch {
    // Logging must never break plugin startup.
  }
  // Per-agent service cache. The payload is the `{ agent, source, signal }`
  // envelope; a bare agent is accepted for forward tolerance. Never throws
  // into the host; a miss simply leaves the session uncached for live-read
  // fallback at evaluation time.
  try {
    context.on("agent/created", (payload: unknown) => {
      try {
        const envelope = (payload ?? {}) as Record<string, unknown>;
        const raw = envelope.agent ?? payload;
        if (typeof raw !== "object" || raw === null) return;
        const record = raw as Record<string, unknown>;
        const id = readRecordSessionId(record);
        if (id === null) return;
        const ctx = record.ctx as { get?: (name: string) => unknown } | null;
        if (ctx === null || typeof ctx !== "object" || typeof ctx.get !== "function") return;
        const narrowed = ctx as { get: (name: string) => unknown };
        const services: AgentServices = { ctx: narrowed };
        try {
          const meter = narrowed.get("tokenMeter");
          if (isTokenMeterLike(meter)) services.meter = meter;
        } catch {
          // One unreadable scope must not block the other.
        }
        try {
          const service = narrowed.get("compaction");
          if (isCompactionServiceLike(service)) services.compaction = service;
        } catch {
          // Absent backend here; the command-scope capture may still cover it.
        }
        boundedSet(agentServices, id, services);
      } catch {
        // Never break the host for a cache miss.
      }
    });
  } catch {
    // The cache is an optimization; live reads below still apply.
  }
  // Session teardown eviction: a long-lived TUI creates one cache entry per
  // session, so drops keep the map bounded alongside the FIFO cap below.
  try {
    context.on("agent/disposed", (payload: unknown) => {
      try {
        const envelope = (payload ?? {}) as Record<string, unknown>;
        const raw = envelope.agent ?? payload;
        if (typeof raw !== "object" || raw === null) return;
        const id = readRecordSessionId(raw as Record<string, unknown>);
        if (id === null) return;
        agentServices.delete(id);
      } catch {
        // Never break the host for cache hygiene.
      }
    });
  } catch {
    // The FIFO cap still bounds growth without disposal events.
  }
  const localCompactionForAgent = (agent: unknown): CompactionService | null => {
    if (typeof agent !== "object" || agent === null) return null;
    const record = agent as Record<string, unknown>;
    const id = readRecordSessionId(record);
    const cached = id === null ? undefined : agentServices.get(id)?.compaction;
    if (cached !== undefined) return cached;
    // Live read: the backend starts on first use, so an agent created
    // before startup must not pin a miss into the cache.
    const ctx = record.ctx as { get?: (name: string) => unknown } | null;
    let resolved: CompactionService | null = null;
    if (ctx !== null && typeof ctx === "object" && typeof ctx.get === "function") {
      try {
        const service = ctx.get("compaction");
        if (isCompactionServiceLike(service)) resolved = service;
      } catch {
        // Fall through to preset-isolate service lookup.
      }
    }
    if (resolved === null) resolved = presetCompactionForAgent(context, agent);
    if (resolved !== null) {
      if (id !== null) {
        const existing = agentServices.get(id);
        if (existing !== undefined) {
          existing.compaction = resolved;
        } else if (ctx !== null && typeof ctx === "object" && typeof ctx.get === "function") {
          boundedSet(agentServices, id, {
            ctx: ctx as { get: (name: string) => unknown },
            compaction: resolved,
          });
        }
      }
      return resolved;
    }
    return null;
  };
  const compactionForAgent = (agent: unknown): CompactionService | null =>
    localCompactionForAgent(agent) ?? rootServices.compaction;
  // Preset-engine affinity for Brain-initiated task-complete: an agent's own
  // preset engine always wins. When none resolves locally, borrow root (and
  // allow `/compact` fallback) only when preset intent is unknown or unbound;
  // a preset that mounts a compaction group whose service is not ready yet
  // keeps its stash for a later idle, and a preset with no compaction row
  // never borrows root for task-complete.
  const taskCompleteCompactionForAgent = async (
    agent: unknown,
  ): Promise<TaskCompleteCompactionResolution> => {
    const local = localCompactionForAgent(agent);
    if (local !== null) return { kind: "service", service: local };
    const expectation = await presetCompactionExpectation(context, agent);
    if (expectation === "no-engine") return { kind: "no-preset-engine" };
    if (expectation === "has-engine") return { kind: "service-not-ready" };
    return { kind: "fallback" };
  };
  // Command dispatch resolves the same way: live agent-scope read, then the
  // command-scope capture. No per-session cache — the dispatch object is
  // composition-wide, so a fresh read each attempt is cheapest.
  const commandsForAgent = (agent: unknown): CommandsService | null => {
    if (typeof agent === "object" && agent !== null) {
      const ctx = (agent as Record<string, unknown>).ctx as {
        get?: (name: string) => unknown;
      } | null;
      if (ctx !== null && typeof ctx === "object" && typeof ctx.get === "function") {
        try {
          const service = ctx.get("commands");
          if (isCommandsLike(service)) return service;
        } catch {
          // Fall through to the command-scope capture.
        }
      }
    }
    return rootServices.commands;
  };
  // Active tool-result pruner resolution per session: when an agent scope is
  // cached for the session (agentServices), preset isolate-realm pruner via
  // official agentPresets.serviceFor first (respects per-preset
  // thresholdChars/headChars/tailChars budgets), then live agent-scope
  // ctx.get("toolResultPruner"); otherwise root capture. Never cached on the
  // session runtime so late-starting pruners resolve on later turns.
  const prunerForSession = (sessionId: string): ToolResultPrunerLike | null => {
    const ctx = agentServices.get(sessionId)?.ctx ?? null;
    if (ctx !== null) {
      const presetPruner = presetServiceForAgentContext(context, ctx, "toolResultPruner");
      if (isToolResultPrunerLike(presetPruner)) return presetPruner;
      try {
        const live = ctx.get("toolResultPruner");
        if (isToolResultPrunerLike(live)) return live;
      } catch {
        // Fall through to the root capture.
      }
    }
    return rootServices.pruner;
  };
  // The meter resolves per evaluation and is never pinned: cached service,
  // live agent-scope read (self-healing when `agent/created` was missed),
  // then the root capture. Absent everywhere skips evaluation with the
  // stash untouched.
  const meterForSession = (sessionId: string): TokenMeterLike | null => {
    const services = agentServices.get(sessionId);
    if (services === undefined) return rootServices.meter;
    if (services.meter !== undefined) return services.meter;
    try {
      const meter = services.ctx.get("tokenMeter");
      if (isTokenMeterLike(meter)) {
        services.meter = meter;
        return meter;
      }
    } catch {
      // Fall through to the root capture.
    }
    return rootServices.meter;
  };
  // Synchronous per-project enablement read from the mtime cache warmed by the
  // async hooks, shared by live `cache-step` observation and compaction shaping.
  const configForSession = (sessionId: string) => {
    const cwd = sessionCwds.get(sessionId);
    if (cwd === undefined) return undefined;
    return cachedProjectConfig(cwd, config).contextManagement;
  };
  const cacheStepDeps: DshCacheStepDeps = {
    ...baseDeps,
    enabled: config.contextManagement.enabled,
    configForSession,
  };
  registerDshCacheStepStream(context, cacheStepDeps, runtime);

  // Session observers (tool counter, usage, trigger evaluation, compaction
  // receipts). Pure observer: never calls next(), never throws into host.
  // The context-management block resolves per session project; the profile
  // block is the fallback.
  registerSessionObservers(
    context,
    {
      ...baseDeps,
      config: config.contextManagement,
      meterForSession,
      prunerForSession,
      resolveConfig: projectDirectory =>
        resolveEffectiveConfig(projectDirectory).then(c => c.contextManagement),
    },
    runtime,
    createDshCacheStepEmitter(cacheStepDeps, runtime),
  );
  // Loop-timed enforcement of stashed compaction intent: pre-step for
  // pressure, agent-idle for task-complete compactNow (with idle-only
  // `/compact` last-resort fallback) since compactNow refuses mid-loop.
  registerLoopEnforcement(
    context,
    {
      ...baseDeps,
      config: config.contextManagement,
      compactionForAgent,
      taskCompleteCompactionForAgent,
      commandsForAgent,
      resolveConfig: projectDirectory =>
        resolveEffectiveConfig(projectDirectory).then(c => c.contextManagement),
    },
    runtime,
  );

  // Compaction shaping: extends the trailing summarization instruction.
  // Registered unconditionally (like the preamble hook): it needs no host
  // service, and gates itself on config + Brain availability per request.
  // The sync hook cannot do IO, so per-project enablement reads the mtime
  // cache warmed by the async sites; unknown sessions use the profile value.
  registerCompactionShaping(context, {
    enabled: config.contextManagement.enabled,
    brainPaths: [...DEFAULT_BRAIN_PATHS],
    isBrainAvailable,
    configForSession,
  });
}

// Reads a service from an Agent's isolated preset group via the official
// host `agentPresets.serviceFor({ ctx: agentCtx }, name)` method (public API on
// `@deepseek-ai/dsh-agent-preset-registry`; serviceFor reads only `agent.ctx`).
// Keeps `this` bound to the registry (`this.generationFor` inside serviceFor)
// and returns null on any missing registry or throwing scope. Never reads file
// paths or plugin folders.
function presetServiceForAgentContext(
  context: Context,
  agentCtx: unknown,
  serviceName: string,
): unknown {
  if (typeof agentCtx !== "object" || agentCtx === null) return null;
  try {
    const getService = (context as unknown as { get?: (name: string) => unknown }).get;
    if (typeof getService !== "function") return null;
    const registry = getService.call(context, "agentPresets");
    if (typeof registry !== "object" || registry === null) return null;
    const serviceFor = (registry as Record<string, unknown>).serviceFor;
    if (typeof serviceFor !== "function") return null;
    return Reflect.apply(serviceFor, registry, [{ ctx: agentCtx }, serviceName]);
  } catch {
    return null;
  }
}

function presetCompactionForAgent(context: Context, agent: unknown): CompactionService | null {
  if (typeof agent !== "object" || agent === null) return null;
  const agentCtx = (agent as Record<string, unknown>).ctx;
  const service = presetServiceForAgentContext(context, agentCtx, "compaction");
  return isCompactionServiceLike(service) ? service : null;
}

// Reads preset composition intent through public `agentPresets` methods only
// (`composedPreset` and `compositionInventory`, verified on DSH 0.4.0-rc.1;
// method-bound via Reflect.apply). Returns `"unknown"` whenever the host
// lacks these APIs or a preset/generation cannot be resolved, so callers keep
// their legacy fallback rather than starving unknown hosts.
async function presetCompactionExpectation(
  context: Context,
  agent: unknown,
): Promise<"has-engine" | "no-engine" | "unknown"> {
  if (typeof agent !== "object" || agent === null) return "unknown";
  const agentCtx = (agent as Record<string, unknown>).ctx;
  if (typeof agentCtx !== "object" || agentCtx === null) return "unknown";
  try {
    const contextGet = (context as unknown as { get?: (name: string) => unknown }).get;
    let registry: unknown =
      typeof contextGet === "function"
        ? Reflect.apply(contextGet, context, ["agentPresets"])
        : null;
    if (typeof registry !== "object" || registry === null) {
      const ctxGet = (agentCtx as { get?: (name: string) => unknown }).get;
      registry =
        typeof ctxGet === "function" ? Reflect.apply(ctxGet, agentCtx, ["agentPresets"]) : null;
    }
    if (typeof registry !== "object" || registry === null) return "unknown";
    const methods = registry as Record<string, unknown>;
    if (
      typeof methods.composedPreset !== "function"
      || typeof methods.compositionInventory !== "function"
    ) {
      return "unknown";
    }
    const presetId = Reflect.apply(methods.composedPreset, registry, [agentCtx]);
    if (typeof presetId !== "string" || presetId === "") return "unknown";
    const inventory: unknown = await Reflect.apply(methods.compositionInventory, registry, []);
    if (!Array.isArray(inventory)) return "unknown";
    for (const entry of inventory) {
      if (typeof entry !== "object" || entry === null) continue;
      const candidate = entry as Record<string, unknown>;
      if (candidate.id !== presetId) continue;
      if (typeof candidate.broken === "string" || !Array.isArray(candidate.rows)) return "unknown";
      const hasEngine = candidate.rows.some(row => {
        if (typeof row !== "object" || row === null) return false;
        const record = row as Record<string, unknown>;
        if (record.enabled === false) return false;
        const moduleName = typeof record.moduleName === "string" ? record.moduleName : "";
        const entryId = typeof record.entryId === "string" ? record.entryId : "";
        return (
          (moduleName.includes("compaction") && !moduleName.includes("pruner"))
          || entryId === "compaction"
          || entryId === "compaction-basic"
          || entryId.endsWith(":compaction-basic")
        );
      });
      return hasEngine ? "has-engine" : "no-engine";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

// Narrowing guards for host services read through untyped scopes. Shape
// checks only: a structurally valid service is adopted, anything else is
// treated as absent (a miss, never a throw).
function isTokenMeterLike(value: unknown): value is TokenMeterLike {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.measure === "function" && typeof record.contextPressure === "function";
}

function isCompactionServiceLike(value: unknown): value is CompactionService {
  if (typeof value !== "object" || value === null) return false;
  return typeof (value as Record<string, unknown>).compactIfNeeded === "function";
}

function isCommandsLike(value: unknown): value is CommandsService {
  if (typeof value !== "object" || value === null) return false;
  return typeof (value as Record<string, unknown>).execute === "function";
}

// Session identity off an untyped agent record. Fail closed: null callers
// skip per-session tracking rather than keying under a substitute.
function readRecordSessionId(record: Record<string, unknown>): string | null {
  const session = record.session;
  if (typeof session !== "object" || session === null) return null;
  const id = (session as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

// Per-session service caches stay bounded: a long-lived TUI creates one
// entry per session, so FIFO-evict past the cap (disposal eviction above
// handles the common path; this bounds the rest). Maps preserve insertion
// order, so the first key is the oldest.
const MAX_CACHED_SESSIONS = 100;

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  if (map.size > MAX_CACHED_SESSIONS) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

function readAgentSessionId(agent: Agent): string | null {
  // Fail closed without a session identity: callers skip per-session
  // tracking rather than keying state under a substituted namespace.
  const session = (agent as unknown as Record<string, unknown>).session;
  if (typeof session !== "object" || session === null) return null;
  const id = (session as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

function readAgentCwd(agent: Agent): string {
  const session = (agent as unknown as Record<string, unknown>).session;
  if (typeof session === "object" && session !== null) {
    const header = (session as Record<string, unknown>).header;
    if (typeof header === "object" && header !== null) {
      const cwd = (header as Record<string, unknown>).cwd;
      if (typeof cwd === "string") return cwd;
    }
  }
  return process.cwd();
}

type AgentPreambleRender = {
  readonly text: string;
  readonly available: boolean;
  // Policy hash the render was scrubbed under: the per-agent cache
  // re-renders on mismatch instead of serving stale verbatim secrets.
  readonly policyHash: string;
};

async function renderAgentPreamble(
  agent: Agent,
  redactPolicy: RedactPolicy | Promise<RedactPolicy>,
): Promise<AgentPreambleRender> {
  const projectDirectory = readAgentCwd(agent);
  const home = homedir();
  const snapshotPromise = loadMemorySnapshot(projectDirectory, home, true);
  const rootsPromise = resolveBrainRoots(projectDirectory, home);
  const policy = await redactPolicy;
  const roots = await rootsPromise;
  const rendered = renderPreamble(
    await snapshotPromise,
    {
      shared: roots.sharedDisplay,
      private: roots.privateDisplay,
      user: roots.userDisplay,
      legacyIgnored: {
        private: roots.privateLegacyAlsoExists,
        shared: roots.sharedLegacyAlsoExists,
        user: roots.userLegacyAlsoExists,
      },
    },
    policy,
  );
  return {
    text: rendered.content,
    available: rendered.loaded && rendered.initialized,
    policyHash: redactConfigHash(policy),
  };
}
