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
const CUSTOM_PROFILE_VCC_CAUTION = `Caution: on DSH 0.4.0-rc.2 + dsh-tui, dsh-compaction-vcc@2.3.0 stock automatic preset takeover can break all presets (MODULE_NOT_FOUND / never started) unless the profile root resolves preset baseUrl. Helper does not write that shim automatically. See https://github.com/ccch1mneyyy/dsh-TUI/issues/2373 and the compaction-takeover-baseurl.mjs wrapper pattern documented in https://github.com/tingfeng-droid/dsh-compaction-vcc/pull/9#issuecomment-8273936918. Restart the profile and verify agentPresets preset health before relying on it.`;

export const installDeepSeek = Effect.fn("installDeepSeek")(function* (
  context: CliContext,
  withVcc: boolean | null,
  profile: string | null,
) {
  const profiles = profile === null ? ["web", "desktop"] : [profile];
  const sections: string[] = [];
  let exitCode = 0;
  for (const target of profiles) {
    const result = yield* installProfile(target, context.cwd, DEEPSEEK_PLUGIN, "");
    sections.push(result.output);
    if (result.exitCode !== 0) exitCode = 1;
  }
  if (withVcc === true) {
    for (const target of profiles) {
      const engine = yield* installProfile(target, context.cwd, DEEPSEEK_VCC_ENGINE, "VCC engine ");
      sections.push(engine.output);
      if (engine.exitCode !== 0) exitCode = 1;
    }
    sections.push("", MANUAL_INSTALL_HINT, "", ENGINE_MANUAL_HINT);
    if (profile !== null && profile !== "web" && profile !== "desktop") {
      sections.push("", CUSTOM_PROFILE_VCC_CAUTION);
    }
  } else if (withVcc === null) {
    const installCommand =
      profile === null ? "install deepseek" : `install deepseek --profile ${profile}`;
    sections.push("", MANUAL_INSTALL_HINT, "", vccSkippedHint(installCommand, DEEPSEEK_VCC_ENGINE));
  } else {
    sections.push("", MANUAL_INSTALL_HINT);
  }
  return { exitCode, output: sections.join("\n") } satisfies CliResult;
});

function installProfile(profile: string, cwd: string, pkg: string, label: string) {
  return runProcess("dsh", ["plugin", "--profile", profile, "add", pkg], cwd, null).pipe(
    Effect.map(result => profileResult(profile, label, result)),
  );
}

function profileResult(profile: string, label: string, result: ProcessResult): CliResult {
  const displayName = profile === "web" ? "Web" : profile === "desktop" ? "Desktop" : profile;
  const name = `${label}${displayName}`;
  if (!result.ok) return { exitCode: 1, output: `✗ ${name}: Could not run dsh: ${result.error}` };
  if (result.exitCode !== 0) {
    return {
      exitCode: result.exitCode,
      output: `✗ ${name}: ${result.output || "Plugin installation failed"}`,
    };
  }
  return { exitCode: 0, output: `✓ ${name}: ${result.output || "Plugin installed"}` };
}
