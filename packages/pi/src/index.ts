import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderPreamble } from "@jwitmann/vcc-brain-core/preamble";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import packageJson from "../package.json" with { type: "json" };
import { registerCommands } from "./commands.ts";
import { registerPiCompactionShaping, resetPiVerbatimSessions } from "./compaction-shaping.ts";
import {
  maybeTrimPiContext,
  piStateRoots,
  registerPiContextManagement,
  resetPiSnapshotSeen,
} from "./context-handler.ts";
import { maybeRefreshPiPreambleAndRemind, resetPiRefreshState } from "./refresh.ts";
import { registerPiCrossSessionRecall } from "./search-sessions.ts";
import { registerPiTriggers, resetPiTriggerState } from "./triggers.ts";

export default function operatorPi(pi: ExtensionAPI): void {
  let message: Awaited<ReturnType<typeof renderMessage>> | null = null;
  let pending: Promise<Awaited<ReturnType<typeof renderMessage>>> | null = null;
  let recoveryNoticeShown = false;
  let failureNoticeShown = false;
  const detail = installationDetail(import.meta.url);

  registerCommands(pi);
  registerPiContextManagement(pi);
  registerPiCrossSessionRecall(pi);
  registerPiCompactionShaping(pi);
  registerPiTriggers(pi);

  pi.on("context", async (event, context) => {
    try {
      pending ??= renderMessage(context.cwd);
      message ??= await pending;
      if (!message.loaded && context.hasUI && !recoveryNoticeShown) {
        recoveryNoticeShown = true;
        context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Unavailable"));
        context.ui.notify(
          "VCC Brain memory failed to load. The agent is attempting to recover.",
          "error",
        );
      }
      try {
        await maybeTrimPiContext(
          event.messages as Parameters<typeof maybeTrimPiContext>[0],
          context,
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
        const composed = await maybeRefreshPiPreambleAndRemind({
          sessionID: context.sessionManager.getSessionId(),
          receiptRoot: piStateRoots(context.sessionManager.getSessionDir()).receiptRoot,
          projectDirectory: context.cwd,
          homeDirectory: homedir(),
          messages: event.messages,
          usageTokens: context.getContextUsage()?.tokens ?? null,
          baseContent: message.text,
          renderFresh: async () => {
            const fresh = await renderMessage(context.cwd);
            return { loaded: fresh.loaded, text: fresh.text };
          },
        });
        if (composed.refreshed) {
          message = {
            loaded: true,
            text: composed.content,
            value: {
              role: "user" as const,
              content: [{ type: "text" as const, text: composed.content }],
              timestamp: Date.now(),
            },
          };
          pending = Promise.resolve(message);
          prepend = message.value;
        } else if (composed.content !== message.text) {
          prepend = {
            role: "user" as const,
            content: [{ type: "text" as const, text: composed.content }],
            timestamp: Date.now(),
          };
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
    try {
      resetPiSnapshotSeen(context.sessionManager.getSessionId());
      resetPiTriggerState(context.sessionManager.getSessionId());
      resetPiRefreshState(context.sessionManager.getSessionId());
      resetPiVerbatimSessions(context.sessionManager.getSessionId());
    } catch {
      resetPiSnapshotSeen();
      resetPiTriggerState();
      resetPiRefreshState();
      resetPiVerbatimSessions(undefined);
    }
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
  return {
    loaded: preamble.loaded,
    text: preamble.content,
    value: {
      role: "user" as const,
      content: [{ type: "text" as const, text: preamble.content }],
      timestamp: Date.now(),
    },
  };
}
