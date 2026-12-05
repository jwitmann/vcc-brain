import { Effect } from "effect";

import type { CliContext, CliResult } from "../../utils.ts";
import { type ProcessResult, runProcess } from "../common.ts";
import { DEEPSEEK_VCC_ENGINE, vccSkippedHint } from "./vcc-engine.ts";

const DEEPSEEK_PLUGIN = "@jwitmann/vcc-brain-deepseek";
const MANUAL_INSTALL_HINT = `To install a profile manually, run:

  dsh plugin --profile <profile-name> add ${DEEPSEEK_PLUGIN}

If the desktop profile was not installed, quit the desktop application and install manually.`;
const ENGINE_MANUAL_HINT = `To install the VCC engine manually, run:

  dsh plugin --profile <profile-name> add ${DEEPSEEK_VCC_ENGINE}`;

export const installDeepSeek = Effect.fn("installDeepSeek")(function* (
  context: CliContext,
  withVcc: boolean | null,
) {
  const web = yield* installProfile("web", context.cwd, DEEPSEEK_PLUGIN, "");
  const desktop = yield* installProfile("desktop", context.cwd, DEEPSEEK_PLUGIN, "");
  const sections = [web.output, desktop.output];
  let exitCode = web.exitCode === 0 && desktop.exitCode === 0 ? 0 : 1;
  if (withVcc === true) {
    const engineWeb = yield* installProfile("web", context.cwd, DEEPSEEK_VCC_ENGINE, "VCC engine ");
    const engineDesktop = yield* installProfile(
      "desktop",
      context.cwd,
      DEEPSEEK_VCC_ENGINE,
      "VCC engine ",
    );
    sections.push(engineWeb.output, engineDesktop.output);
    if (engineWeb.exitCode !== 0 || engineDesktop.exitCode !== 0) {
      exitCode = 1;
    }
    sections.push("", MANUAL_INSTALL_HINT, "", ENGINE_MANUAL_HINT);
  } else if (withVcc === null) {
    sections.push(
      "",
      MANUAL_INSTALL_HINT,
      "",
      vccSkippedHint("install deepseek", DEEPSEEK_VCC_ENGINE),
    );
  } else {
    sections.push("", MANUAL_INSTALL_HINT);
  }
  return { exitCode, output: sections.join("\n") } satisfies CliResult;
});

function installProfile(profile: "web" | "desktop", cwd: string, pkg: string, label: string) {
  return runProcess("dsh", ["plugin", "--profile", profile, "add", pkg], cwd, null).pipe(
    Effect.map(result => profileResult(profile, label, result)),
  );
}

function profileResult(
  profile: "web" | "desktop",
  label: string,
  result: ProcessResult,
): CliResult {
  const name = `${label}${profile === "web" ? "Web" : "Desktop"}`;
  if (!result.ok) return { exitCode: 1, output: `✗ ${name}: Could not run dsh: ${result.error}` };
  if (result.exitCode !== 0) {
    return {
      exitCode: result.exitCode,
      output: `✗ ${name}: ${result.output || "Plugin installation failed"}`,
    };
  }
  return { exitCode: 0, output: `✓ ${name}: ${result.output || "Plugin installed"}` };
}
