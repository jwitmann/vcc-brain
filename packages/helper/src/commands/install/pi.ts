import { Effect } from "effect";

import type { CliContext, CliResult } from "../../utils.ts";
import { runProcess } from "../common.ts";
import {
  PI_VCC_ENGINE,
  vccFailedLine,
  vccInstalledLine,
  vccSkippedHint,
  vccUnavailableLine,
} from "./vcc-engine.ts";

const PI_PLUGIN = "npm:@jwitmann/vcc-brain-pi";

export const installPi = Effect.fn("installPi")(function* (
  context: CliContext,
  withVcc: boolean | null,
) {
  const brain = yield* runProcess("pi", ["install", PI_PLUGIN], context.cwd, null);
  if (!brain.ok) {
    return { exitCode: 1, output: `✗ Could not run pi: ${brain.error}` } satisfies CliResult;
  }
  if (withVcc !== true) {
    if (brain.exitCode !== 0) {
      return {
        exitCode: brain.exitCode,
        output: brain.output || "Pi plugin installation failed",
      } satisfies CliResult;
    }
    return {
      exitCode: 0,
      output:
        withVcc === null
          ? `${brain.output}\n${vccSkippedHint("install pi", PI_VCC_ENGINE)}`
          : brain.output,
    } satisfies CliResult;
  }
  const brainLine = brain.output || "Pi plugin installation failed";
  const engine = yield* runProcess("pi", ["install", PI_VCC_ENGINE], context.cwd, null);
  if (!engine.ok) {
    return {
      exitCode: 1,
      output: `${brainLine}\n${vccUnavailableLine("pi", engine.error)}`,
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
