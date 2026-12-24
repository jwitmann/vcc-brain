import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type AgentPolicy,
  DEFAULT_AGENT_POLICY,
  resolveAgentGuidanceText,
} from "@jwitmann/vcc-brain-core/agent-policy";
import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderPreamble } from "@jwitmann/vcc-brain-core/preamble";
import { scrubGuidanceText } from "@jwitmann/vcc-brain-core/redact";
import { DEFAULT_REDACT_POLICY, redactConfigHash } from "@jwitmann/vcc-brain-core/redact/policy";

import packageJson from "../package.json" with { type: "json" };
import { resolvePiAgentPolicy } from "./agents.ts";
import { loadPiBrainConfigs } from "./brain-config.ts";
import {
  capturePiCacheStepContext,
  clearPiCacheStepPending,
  registerPiCacheStep,
} from "./cache-step.ts";
import { registerCommands } from "./commands.ts";
import { registerPiCompactionLifecycle } from "./compaction-shaping.ts";
import {
  loadPiRedactPolicy,
  maybeTrimPiContext,
  memoPiProjectConfigBlock,
  piStateRoots,
  registerPiContextManagement,
  resolvePiTuckPresent,
  syncPiSessionRecallToolActivity,
} from "./context-handler.ts";
import { maybeRefreshPiPreambleAndRemind } from "./refresh.ts";
import { registerPiCrossSessionRecall } from "./search-sessions.ts";
import {
  createPiSessionRuntime,
  isPiBrainAvailable,
  piSessionDir,
  piSessionID,
  resetPiSessionRuntime,
  setPiBrainAvailable,
} from "./session-runtime.ts";
import { registerPiTriggers } from "./triggers.ts";

export default async function operatorPi(pi: ExtensionAPI): Promise<void> {
  const runtime = createPiSessionRuntime();
  const warnedGuidanceFiles = new Set<string>();
  let message: Awaited<ReturnType<typeof renderMessage>> | null = null;
  let pending: Promise<Awaited<ReturnType<typeof renderMessage>>> | null = null;
  let recoveryNoticeShown = false;
  let failureNoticeShown = false;
  const detail = installationDetail(import.meta.url);

  registerCommands(pi);
  // Same-session recall/search register in Pi's registry; under pi-tuck they
  // are removed from the active loadout so only one checkpoint pointer model
  // is offered to the model. read_omitted and cross-session tools stay active.
  registerPiContextManagement(pi, runtime);
  registerPiCacheStep(pi, runtime);
  registerPiCrossSessionRecall(pi);
  registerPiCompactionLifecycle(pi, runtime);
  registerPiTriggers(pi, runtime);

  pi.on("context", async (event, context) => {
    // Generation guard (B2): shutdown bumps the runtime epoch, so any
    // continuation below that outlives a session replacement sees a stale
    // generation and returns the request untouched instead of committing
    // the previous session's render into the new session's cache.
    const generation = runtime.epoch;
    const isCurrent = () => generation === runtime.epoch;
    try {
      // A new session never inherits a warm cache: drop it before doing
      // any work so the preamble and the Brain mark below always belong
      // to the session being served, even without an intervening shutdown.
      // The factory-global cache stays single-slot (Pi runs one active
      // session); truly concurrent sessions serialize through re-renders.
      const sessionID = piSessionID(context);
      // A new `context` pass supersedes any unconsumed prior outbound capture,
      // including on early/stale/error return paths below that never capture.
      // Two-phase hosts populate pending from `context_with_system` right after.
      clearPiCacheStepPending(runtime, sessionID);
      if (sessionID !== null && message !== null && sessionID !== runtime.preambleSessionID) {
        message = null;
        pending = null;
      }
      // Render kickoff stays synchronous (coalescing relies on it): the
      // policy below resolves concurrently with the render flight, and
      // opted-out agents drop the result instead of awaiting it. Worst
      // case this pays one cached brain load per opted-out session.
      // Availability revalidation stays ahead of the kickoff: on a miss
      // the cache drops, so the kickoff below re-renders fresh.
      if (sessionID !== null && message !== null && isPiBrainAvailable(runtime, sessionID)) {
        // Availability revalidation (Phase 5 residual): a Brain deleted
        // mid-session must fail closed even when refresh is disabled and
        // the preamble cache is warm. Only roots present at render time
        // count — a root that never existed cannot go missing. On a miss
        // the cache drops, so this same event re-renders fresh and the
        // Brain gates fail closed with the usual refusal receipt.
        if (await piCachedRootsMissing(message.existingRoots)) {
          message = null;
          pending = null;
        }
      }
      pending ??= renderMessage(context.cwd);
      // The project-config read below delays this event's own await past the
      // rejection window, so mark handling up front: rejections still
      // surface to whoever awaits the shared promise below.
      pending.catch(() => undefined);
      // Per-agent override, resolved per event against the memoized
      // project config block that trim and refresh share below (one
      // `.vcc-brain/config.json` read per event). Invalid config degrades
      // to the default policy; refresh below stays idle on the same failure.
      const loadConfigBlock = memoPiProjectConfigBlock(context.cwd, undefined);
      let policy: AgentPolicy = DEFAULT_AGENT_POLICY;
      try {
        const configs = await loadPiBrainConfigs(context.cwd, loadConfigBlock);
        policy = resolvePiAgentPolicy(configs.agents, context);
      } catch {
        // Keep the default policy: current behavior.
      }
      // Render-time policy, shared with the cache check below: the memoized
      // project config block serves both with one file read per event. A
      // broken block falls back to default-on (safe direction).
      const redactPolicy = await loadPiRedactPolicy(context.cwd, loadConfigBlock).catch(
        () => DEFAULT_REDACT_POLICY,
      );
      // Policy-flip eviction: the single-slot cache carries the hash it was
      // rendered under (like the opencode-v2 cache key). A flip drops the
      // stale render so the kickoff below re-renders under the new policy
      // instead of serving verbatim secrets the new policy no longer allows.
      if (message !== null && message.policyHash !== redactConfigHash(redactPolicy)) {
        message = null;
        pending = null;
      }
      // Deliberately called even right after the cache-miss kickoff above:
      // the second call returns the same in-flight promise (coalesced), and
      // keeping the sync kickoff before the awaits below is what prevents a
      // duplicate render. On a policy flip the first render is awaited past
      // the project-config read and then discarded; that wasted render is the
      // price of never letting an event observe a half-resolved cache.
      pending ??= renderMessage(context.cwd);
      pending.catch(() => undefined);
      const warnGuidance = (warnedMessage: string): void => {
        if (context.hasUI) {
          context.ui.notify(warnedMessage, "warning");
        }
      };
      // Guidance enters the turn verbatim (briefs, inline config): scrub
      // the fragment through the render-time policy. A detector failure
      // drops the fragment, never the turn.
      const guidanceText = scrubGuidanceText(
        await resolveAgentGuidanceText(policy, context.cwd, warnedGuidanceFiles, warnGuidance),
        redactPolicy,
      );
      // Trim runs for every agent class: reduction is not a memory
      // surface. Shared with the normal path below.
      const runTrim = async (): Promise<void> => {
        try {
          // Idempotent loadout holster before trim (also covers reloads or
          // load-order races after session_start).
          syncPiSessionRecallToolActivity(pi, resolvePiTuckPresent(runtime, pi, undefined));
        } catch {
          // Best-effort: tool filter failures never block TRIM.
        }
        try {
          await maybeTrimPiContext(
            event.messages as Parameters<typeof maybeTrimPiContext>[0],
            context,
            runtime,
            loadConfigBlock,
          );
        } catch {
          // Trim is best-effort: a failed pass leaves the messages intact.
        }
      };
      if (!policy.memoryContext) {
        // Agents without memory context skip the render and refresh
        // below; guidance-only agents still receive their own brief.
        await runTrim();
        if (guidanceText === "") {
          await capturePiCacheStepContext(event.messages, context, runtime, loadConfigBlock);
          return { messages: event.messages };
        }
        const guidanceOutgoing = [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: guidanceText }],
            timestamp: Date.now(),
          },
          ...event.messages,
        ];
        await capturePiCacheStepContext(guidanceOutgoing, context, runtime, loadConfigBlock);
        return { messages: guidanceOutgoing };
      }
      let rendered: Awaited<ReturnType<typeof renderMessage>>;
      try {
        rendered = await pending;
      } catch (cause) {
        // A rejected render must not poison every later turn: drop the
        // cached promise (and any half-established cache) so the next
        // event retries fresh, then fail closed for this call.
        message = null;
        pending = null;
        throw cause;
      }
      if (!isCurrent()) {
        return { messages: event.messages };
      }
      // A concurrent session may have committed while this render flew:
      // re-check before touching the shared cache.
      if (sessionID !== null && message !== null && sessionID !== runtime.preambleSessionID) {
        message = null;
      }
      // Brain availability follows fresh renders only: a cache-served event
      // keeps the previous mark, and a proven-unloaded fresh render (or a
      // failed refresh render) clears it. Re-reading Brain files on every
      // event would duplicate the fingerprint walk refresh already pays for.
      const hadCache = message !== null;
      message ??= rendered;
      if (sessionID !== null && !hadCache) {
        runtime.preambleSessionID = sessionID;
        setPiBrainAvailable(
          runtime,
          sessionID,
          rendered.loaded === true && rendered.initialized === true,
        );
      }
      if (!message.loaded && context.hasUI && !recoveryNoticeShown) {
        recoveryNoticeShown = true;
        context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Unavailable"));
        context.ui.notify(
          "VCC Brain memory failed to load. The agent is attempting to recover.",
          "error",
        );
      }
      // Trim and refresh/reminders share the memoized block above:
      // one `.vcc-brain/config.json` read per event.
      await runTrim();
      // Refresh-then-remind runs best-effort after trim. Only a
      // successful fresh render replaces the cached preamble (and flips a
      // failed base to loaded): a reminder-only append rides out on an
      // ephemeral message so the cache keeps its loaded flag.
      let prepend = message.value;
      try {
        // Refresh is best-effort and session-scoped: without a live session
        // manager there is nothing to receipt against, so skip it instead
        // of letting a throwing accessor abort the turn.
        const refreshSessionDir = piSessionDir(context);
        if (sessionID !== null && refreshSessionDir !== null) {
          // Captures the fresh render's initialized flag: the refreshed
          // cache and the availability mark below must reflect what the
          // fresh render actually saw, never a hardcoded true.
          let freshInitialized: boolean | null = null;
          let freshPolicyHash: string | null = null;
          const composed = await maybeRefreshPiPreambleAndRemind(
            {
              sessionID,
              receiptRoot: piStateRoots(refreshSessionDir).receiptRoot,
              projectDirectory: context.cwd,
              homeDirectory: homedir(),
              messages: event.messages,
              usageTokens: context.getContextUsage()?.tokens ?? null,
              baseContent: message.text,
              maintenance: policy.maintenance,
              renderFresh: async () => {
                const fresh = await renderMessage(context.cwd);
                freshInitialized = fresh.initialized;
                freshPolicyHash = fresh.policyHash;
                return {
                  loaded: fresh.loaded,
                  initialized: fresh.initialized,
                  text: fresh.text,
                };
              },
            },
            runtime,
            loadConfigBlock,
          );
          if (!isCurrent()) {
            return { messages: event.messages };
          }
          if (composed.refreshed) {
            const initialized = freshInitialized === true;
            // Cache the reminder-free base only: a reminder that fires on
            // the same event rides out on this request's prepend and never
            // becomes part of the stable cached preamble (H7).
            message = {
              loaded: true,
              initialized,
              text: composed.cacheable,
              // The fresh render's own hash: the text above was scrubbed
              // under it. Falls back to this event's policy hash only when
              // the refresh path never rendered (same source, same content).
              policyHash: freshPolicyHash ?? redactConfigHash(redactPolicy),
              existingRoots: message.existingRoots,
              value: {
                role: "user" as const,
                content: [{ type: "text" as const, text: composed.cacheable }],
                timestamp: Date.now(),
              },
            };
            setPiBrainAvailable(runtime, sessionID, initialized);
            pending = Promise.resolve(message);
          }
          // A refresh that proved the Brain unreadable (failed fingerprint
          // or unloaded fresh render) cleared availability but not the
          // cache: evict a previously-initialized cache so the next event
          // re-renders fresh instead of serving the stale preamble and
          // skipping root revalidation forever. A never-initialized
          // canonical diagnostic cache stays cached (existing behavior).
          const baseText = message.text;
          if (message.initialized && !isPiBrainAvailable(runtime, sessionID)) {
            message = null;
            pending = null;
          }
          if (composed.content !== baseText || message === null) {
            prepend = {
              role: "user" as const,
              content: [{ type: "text" as const, text: composed.content }],
              timestamp: Date.now(),
            };
          } else {
            prepend = message.value;
          }
        }
      } catch {
        // Refresh and reminders are best-effort: the cached preamble below
        // still applies.
      }
      if (guidanceText !== "") {
        const first = prepend.content[0];
        const base = first !== undefined && first.type === "text" ? first.text : "";
        prepend = {
          role: "user" as const,
          content: [{ type: "text" as const, text: `${base}\n\n${guidanceText}` }],
          timestamp: Date.now(),
        };
      }
      const outgoing = [prepend, ...event.messages];
      await capturePiCacheStepContext(outgoing, context, runtime, loadConfigBlock);
      return { messages: outgoing };
    } catch (cause) {
      context.abort();
      if (context.hasUI && !failureNoticeShown) {
        failureNoticeShown = true;
        const causeMessage = cause instanceof Error ? cause.message : "Preamble Error";
        context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Error"));
        context.ui.notify(
          `VCC Brain failed to create the session preamble. ${causeMessage}`,
          "error",
        );
      }
      return { messages: event.messages };
    }
  });

  pi.on("session_start", (_event, context) => {
    if (context.hasUI) {
      context.ui.setStatus("__operator", `\u001B[35m· VCC Brain Active (${detail})\u001B[39m`);
    }
  });

  pi.on("session_shutdown", (_event, context) => {
    if (context.hasUI) context.ui.setStatus("__operator", undefined);
    message = null;
    pending = null;
    recoveryNoticeShown = false;
    failureNoticeShown = false;
    // Bump the epoch so in-flight renders and refreshes from the ending
    // session can no longer commit, and release that session's state so a
    // reused session ID never inherits guards, dedup markers, or receipts.
    resetPiSessionRuntime(runtime, piSessionID(context));
  });
}

function installationDetail(moduleUrl: string): string {
  const packageDirectory = dirname(dirname(fileURLToPath(moduleUrl)));
  const separator = process.platform === "win32" ? "\\" : "/";
  return packageDirectory.includes(`${separator}node_modules${separator}`)
    ? `v${packageJson.version}`
    : "Local Build";
}

async function renderMessage(projectDirectory: string) {
  const home = homedir();
  const snapshotPromise = loadMemorySnapshot(projectDirectory, home, true);
  const roots = await resolveBrainRoots(projectDirectory, home);
  // Render-time policy: a broken redact block falls back to default-on
  // (over-scrub, never under-scrub); a mid-session flip takes effect on
  // the next render, and the refresh fingerprint carries the resolved
  // policy so an enabled refresh re-renders on change.
  const redactPolicy = await loadPiRedactPolicy(projectDirectory, undefined).catch(
    () => DEFAULT_REDACT_POLICY,
  );
  const preamble = renderPreamble(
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
    redactPolicy,
  );
  // Roots present at render time: the revalidation below only watches
  // these, so a root that never existed cannot force a re-render.
  const candidates = [roots.privateRoot, roots.sharedRoot, roots.userRoot];
  const presence = await Promise.all(
    candidates.map(async candidate => {
      try {
        await stat(candidate);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return {
    loaded: preamble.loaded,
    initialized: preamble.initialized === true,
    text: preamble.content,
    // Policy hash the render was scrubbed under: the single-slot cache
    // re-renders on mismatch instead of serving stale verbatim secrets.
    policyHash: redactConfigHash(redactPolicy),
    existingRoots: candidates.filter((_, index) => presence[index] === true),
    value: {
      role: "user" as const,
      content: [{ type: "text" as const, text: preamble.content }],
      timestamp: Date.now(),
    },
  };
}

// True when any root present at render time is now gone: the Brain was
// deleted mid-session and the warm cache must not be trusted.
export async function piCachedRootsMissing(roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    try {
      await stat(root);
    } catch {
      return true;
    }
  }
  return false;
}
