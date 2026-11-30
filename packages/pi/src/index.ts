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
import { registerPiTriggers, resetPiTriggerState } from "./triggers.ts";
import {
  maybeTrimPiContext,
  registerPiContextManagement,
  resetPiSnapshotSeen,
} from "./context-handler.ts";

export default function operatorPi(pi: ExtensionAPI): void {
  let message: Awaited<ReturnType<typeof renderMessage>> | null = null;
  let pending: Promise<Awaited<ReturnType<typeof renderMessage>>> | null = null;
  let recoveryNoticeShown = false;
  let failureNoticeShown = false;
  const detail = installationDetail(import.meta.url);

  registerCommands(pi);
  registerPiContextManagement(pi);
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
      return { messages: [message.value, ...event.messages] };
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
    } catch {
      resetPiSnapshotSeen();
      resetPiTriggerState();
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
    value: {
      role: "user" as const,
      content: [{ type: "text" as const, text: preamble.content }],
      timestamp: Date.now(),
    },
  };
}
