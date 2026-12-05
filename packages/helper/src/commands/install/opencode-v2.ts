import { Effect } from "effect";

import type { CliContext, CliResult } from "../../utils.ts";
import { runProcess } from "../common.ts";
import {
  OPENCODE_VCC_ENGINE,
  vccFailedLine,
  vccInstalledLine,
  vccSkippedHint,
  vccUnavailableLine,
} from "./vcc-engine.ts";

const OPENCODE_V2_PLUGIN = "@jwitmann/vcc-brain-opencode-v2@latest";

export const installOpenCodeV2 = Effect.fn("installOpenCodeV2")(function* (
  context: CliContext,
  withVcc: boolean | null,
) {
  const brain = yield* runProcess("opencode", ["plugin", "add", OPENCODE_V2_PLUGIN], context.cwd, {
    NPM_CONFIG_MIN_RELEASE_AGE: "0",
  });
  if (!brain.ok) {
    return { exitCode: 1, output: `✗ Could not run opencode: ${brain.error}` } satisfies CliResult;
  }
  if (withVcc !== true) {
    if (brain.exitCode !== 0) {
      return {
        exitCode: brain.exitCode,
        output: brain.output || "OpenCode V2 plugin installation failed",
      } satisfies CliResult;
    }
    return {
      exitCode: 0,
      output:
        withVcc === null
          ? `${brain.output}\n${vccSkippedHint("install opencode", OPENCODE_VCC_ENGINE)}`
          : brain.output,
    } satisfies CliResult;
  }
  const brainLine = brain.output || "OpenCode V2 plugin installation failed";
  const engine = yield* runProcess(
    "opencode",
    ["plugin", "add", OPENCODE_VCC_ENGINE],
    context.cwd,
    { NPM_CONFIG_MIN_RELEASE_AGE: "0" },
  );
  if (!engine.ok) {
    return {
      exitCode: 1,
      output: `${brainLine}\n${vccUnavailableLine("opencode", engine.error)}`,
    } satisfies CliResult;
  }
  if (engine.exitCode !== 0) {
    return {
      exitCode: engine.exitCode,
      output: `${brainLine}\n${vccFailedLine(engine.output, "VCC engine installation failed")}`,
    } satisfies CliResult;
  }
  return {
    exitCode: brain.exitCode,
    output: `${brainLine}\n${vccInstalledLine(engine.output)}`,
  } satisfies CliResult;
});
