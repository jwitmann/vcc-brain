import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderPreamble } from "@jwitmann/vcc-brain-core/preamble";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import packageJson from "../package.json" with { type: "json" };
import { registerCommands } from "./commands.ts";
import { registerPiCompactionShaping } from "./compaction-shaping.ts";
import {
  loadPiContextConfig,
  maybeTrimPiContext,
  memoPiSettingsBlock,
  piStateRoots,
  registerPiContextManagement,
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
  let message: Awaited<ReturnType<typeof renderMessage>> | null = null;
  let pending: Promise<Awaited<ReturnType<typeof renderMessage>>> | null = null;
  let recoveryNoticeShown = false;
  let failureNoticeShown = false;
  const detail = installationDetail(import.meta.url);

  registerCommands(pi);
  // Same-session recall/search register only in full mode (see "vcc" mode
  // in the implementation spec). The mode reads once at startup: a
  // mid-session settings flip takes effect on the next reload. A failed
  // read defaults to full (per-event gates still fail loud); tools never
  // silently vanish on a transient error.
  let contextManagement: { readonly mode: "full" | "vcc" } | null = null;
  try {
    contextManagement = await loadPiContextConfig(homedir(), undefined);
  } catch {
    contextManagement = null;
  }
  registerPiContextManagement(pi, contextManagement ?? { mode: "full" as const });
  registerPiCrossSessionRecall(pi);
  registerPiCompactionShaping(pi, runtime);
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
      if (sessionID !== null && message !== null && sessionID !== runtime.preambleSessionID) {
        message = null;
        pending = null;
      }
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
      // One settings read per event (P3): trim and refresh/reminders
      // share this memoized block instead of parsing the file twice.
      const loadSettingsBlock = memoPiSettingsBlock(homedir(), undefined);
      try {
        await maybeTrimPiContext(
          event.messages as Parameters<typeof maybeTrimPiContext>[0],
          context,
          runtime,
          loadSettingsBlock,
        );
      } catch {
        // Trim is best-effort: a failed pass leaves the messages intact and
        // the preamble below still applies.
      }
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
          const composed = await maybeRefreshPiPreambleAndRemind(
            {
              sessionID,
              receiptRoot: piStateRoots(refreshSessionDir).receiptRoot,
              projectDirectory: context.cwd,
              homeDirectory: homedir(),
              messages: event.messages,
              usageTokens: context.getContextUsage()?.tokens ?? null,
              baseContent: message.text,
              renderFresh: async () => {
                const fresh = await renderMessage(context.cwd);
                freshInitialized = fresh.initialized;
                return {
                  loaded: fresh.loaded,
                  initialized: fresh.initialized,
                  text: fresh.text,
                };
              },
            },
            runtime,
            loadSettingsBlock,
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
      return { messages: [prepend, ...event.messages] };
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
  const preamble = renderPreamble(await snapshotPromise, {
    shared: roots.sharedDisplay,
    private: roots.privateDisplay,
    user: roots.userDisplay,
    legacyIgnored: {
      private: roots.privateLegacyAlsoExists,
      shared: roots.sharedLegacyAlsoExists,
      user: roots.userLegacyAlsoExists,
    },
  });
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
