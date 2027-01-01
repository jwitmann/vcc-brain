import { spawn } from "node:child_process";
import { Effect, type FileSystem, type Path } from "effect";
import type { ChildProcessSpawner } from "effect/unstable/process";

import { fileFailure } from "./commands/common.ts";
import { indexInit } from "./commands/index/init.ts";
import { indexLint } from "./commands/index/lint.ts";
import { indexStamp } from "./commands/index/stamp.ts";
import { installClaudeCode } from "./commands/install/claude-code.ts";
import { installCodex } from "./commands/install/codex.ts";
import { installDeepSeek } from "./commands/install/deepseek.ts";
import { installOpenCodeV2 } from "./commands/install/opencode-v2.ts";
import { installPi } from "./commands/install/pi.ts";
import { WITHOUT_VCC, WITH_VCC } from "./commands/install/vcc-engine.ts";
import { memoryCheck } from "./commands/memory/check.ts";
import { preamble } from "./commands/preamble.ts";
import { projectInit } from "./commands/project/init.ts";
import { projectStatus } from "./commands/project/status.ts";
import {
  recallCrossForget,
  recallCrossIndex,
  type RecallIndexSpawn,
} from "./commands/recall-cross/index.ts";
import {
  recallCrossQuery,
  recallCrossRecall,
  type RecallSelection,
} from "./commands/recall-cross/query.ts";
import { telemetryHarvest } from "./commands/telemetry/harvest.ts";
import { upgrade } from "./commands/upgrade.ts";
import { userInit } from "./commands/user/init.ts";
import { userStatus } from "./commands/user/status.ts";
import { version } from "./commands/version.ts";
import type { GitRunner } from "./git.ts";
import type { NpmRegistry } from "./npm-registry.ts";
import { renderTable } from "./output.ts";
import type { CliContext, CliResult } from "./utils.ts";

const HELP = `VCC Brain Helper

USER COMMANDS

${renderTable([
  ["help", "Show help for vcc-brain-helper"],
  ["version", "Show the installed version and check for updates"],
  ["upgrade", "Update VCC Brain Helper to the latest release"],
  ["install codex", "Install or update the Codex plugin"],
  [
    "install opencode",
    "Install or update the OpenCode plugin; --with-vcc also installs the VCC engine",
  ],
  [
    "install deepseek",
    "Install or update the DeepSeek plugin; --with-vcc adds the VCC engine; --profile <name> targets one profile",
  ],
  ["install pi", "Install or update the Pi plugin; --with-vcc also installs the VCC engine"],
  ["install claude-code", "Install or update the Claude Code plugin"],
])}

Add --with-vcc to install opencode, install deepseek, or install pi to also install
the deterministic VCC compaction engine. Add --without-vcc for the brain plugin
only with no reminder. Passing the flag is the confirmation: ask the user
which they want before running with --with-vcc, since two of the three engines
are maintained outside this project.
For install deepseek, --profile <name> installs only into that profile instead of
the default web and desktop profiles.

AGENT COMMANDS

${renderTable([
  ["user status", "Show User Partition status"],
  ["user init", "Initialize User Partition and print the setup guide"],
  ["project status", "Show Project Private, Shared, Git ignore, and tracking status"],
  ["project init", "Initialize project partitions and print the setup guide"],
  ["index init", "Show Project Index status and print the setup guide"],
  ["index lint", "Check Project Index structure and frontmatter"],
  ["index stamp", "Stamp Project Index with the current tree hash"],
  ["memory check", "Check that all VCC Brain memory can be loaded"],
  ["recall-cross index", "Sync the cross-session recall index"],
  ["recall-cross forget", "Forget a session from the recall index"],
  ["recall-cross query", "Search past sessions for keywords"],
  ["recall-cross recall", "Restore a past session's turns"],
  ["telemetry harvest", "Harvest per-step cache telemetry from existing harness session logs"],
  ["preamble", "Render the VCC Brain preamble"],
])}`;

const TELEMETRY_USAGE =
  "Usage: telemetry harvest --harness dsh|opencode|pi [--root <path>] --out <path>";

const recallIndexSpawn: RecallIndexSpawn = (command, args, options) =>
  spawn(command, [...args], options);

export function runCli(
  arguments_: ReadonlyArray<string>,
  context: CliContext,
): Effect.Effect<
  CliResult,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | GitRunner.Service
  | NpmRegistry.Service
  | Path.Path
> {
  return Effect.gen(function* () {
    if (arguments_.length === 1 && arguments_[0] === "help") {
      return { exitCode: 0, output: HELP };
    }
    if (arguments_.length === 1 && arguments_[0] === "version") {
      return yield* version(context);
    }
    if (arguments_.length === 1 && arguments_[0] === "preamble") {
      return yield* preamble(context);
    }
    if (arguments_.length === 1 && arguments_[0] === "upgrade") {
      return yield* upgrade(context);
    }
    if (arguments_[0] === "recall-cross") {
      if (arguments_[1] === "index") {
        const rootFlag = arguments_.indexOf("--root");
        if (
          rootFlag >= 0
          && (arguments_[rootFlag + 1] === undefined
            || (arguments_[rootFlag + 1] as string).startsWith("--"))
        ) {
          return { exitCode: 2, output: "Usage: recall-cross index [--root <path>]" };
        }
        const root =
          rootFlag >= 0 ? ((arguments_[rootFlag + 1] as string | undefined) ?? null) : null;
        const positional = arguments_.filter(
          (argument, at) =>
            at > 1
            && argument !== "--root"
            && (rootFlag < 0 || (at !== rootFlag && at !== rootFlag + 1)),
        );
        if (positional.length > 0) {
          return { exitCode: 2, output: "Usage: recall-cross index [--root <path>]" };
        }
        return yield* recallCrossIndex(context, root, Date.now());
      }
      if (arguments_[1] === "forget") {
        const harnessFlag = arguments_.indexOf("--harness");
        if (
          harnessFlag >= 0
          && (arguments_[harnessFlag + 1] === undefined
            || (arguments_[harnessFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output: "Usage: recall-cross forget [--harness dsh|opencode|pi] <session-id>",
          };
        }
        const harness =
          harnessFlag >= 0 ? (arguments_[harnessFlag + 1] as string | undefined) : undefined;
        const positional = arguments_.filter(
          (argument, at) =>
            at > 1
            && argument !== "--harness"
            && (harnessFlag < 0 || (at !== harnessFlag && at !== harnessFlag + 1)),
        );
        const id = positional[0];
        if (id === undefined || positional.length > 1) {
          return {
            exitCode: 2,
            output: "Usage: recall-cross forget [--harness dsh|opencode|pi] <session-id>",
          };
        }
        return yield* recallCrossForget(context, id, harness, Date.now());
      }
      if (arguments_[1] === "query") {
        const harnessFlag = arguments_.indexOf("--harness");
        if (
          harnessFlag >= 0
          && (arguments_[harnessFlag + 1] === undefined
            || (arguments_[harnessFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output: "Usage: recall-cross query [--harness dsh|opencode|pi|all] <keywords>",
          };
        }
        const harness =
          harnessFlag >= 0 ? (arguments_[harnessFlag + 1] as string | undefined) : undefined;
        const rootFlag = arguments_.indexOf("--root");
        if (
          rootFlag >= 0
          && (arguments_[rootFlag + 1] === undefined
            || (arguments_[rootFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output:
              "Usage: recall-cross query [--harness dsh|opencode|pi|all] [--root <path>] <keywords>",
          };
        }
        const root =
          rootFlag >= 0 ? ((arguments_[rootFlag + 1] as string | undefined) ?? null) : null;
        const projectFlag = arguments_.indexOf("--project");
        if (
          projectFlag >= 0
          && (arguments_[projectFlag + 1] === undefined
            || (arguments_[projectFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output:
              "Usage: recall-cross query [--harness dsh|opencode|pi|all] [--project <name>] <keywords>",
          };
        }
        const project =
          projectFlag >= 0 ? (arguments_[projectFlag + 1] as string | undefined) : undefined;
        const projectDirFlag = arguments_.indexOf("--project-dir");
        if (
          projectDirFlag >= 0
          && (arguments_[projectDirFlag + 1] === undefined
            || (arguments_[projectDirFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output:
              "Usage: recall-cross query [--harness dsh|opencode|pi|all] [--project <name>] [--project-dir <path>] <keywords>",
          };
        }
        const projectDir =
          projectDirFlag >= 0
            ? ((arguments_[projectDirFlag + 1] as string | undefined) ?? null)
            : null;
        const topFlag = arguments_.indexOf("--top");
        if (
          topFlag >= 0
          && (arguments_[topFlag + 1] === undefined
            || (arguments_[topFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output: "Usage: recall-cross query [--top <n>] <keywords>",
          };
        }
        let topN: number | undefined;
        if (topFlag >= 0) {
          const parsed = Number.parseInt(arguments_[topFlag + 1] as string, 10);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            return {
              exitCode: 2,
              output: "Usage: recall-cross query [--top <n>] <keywords>",
            };
          }
          topN = parsed;
        }
        const peers: string[] = [];
        for (let at = 0; at < arguments_.length; at += 1) {
          if (arguments_[at] === "--peer") {
            const value = arguments_[at + 1];
            if (value === undefined || (value as string).startsWith("--")) {
              return {
                exitCode: 2,
                output: "Usage: recall-cross query [--peer <name>] <keywords>",
              };
            }
            peers.push(value as string);
          }
        }
        const keywords = arguments_.filter(
          (argument, at) =>
            at > 1
            && argument !== "--harness"
            && argument !== "--root"
            && argument !== "--project"
            && argument !== "--project-dir"
            && argument !== "--peer"
            && argument !== "--top"
            && (harnessFlag < 0 || (at !== harnessFlag && at !== harnessFlag + 1))
            && (rootFlag < 0 || (at !== rootFlag && at !== rootFlag + 1))
            && (projectFlag < 0 || (at !== projectFlag && at !== projectFlag + 1))
            && (projectDirFlag < 0 || (at !== projectDirFlag && at !== projectDirFlag + 1))
            && (topFlag < 0 || (at !== topFlag && at !== topFlag + 1))
            && (at === 0 || arguments_[at - 1] !== "--peer"),
        );
        return yield* recallCrossQuery(
          context,
          keywords,
          {
            harness,
            project,
            peers,
            root,
            topN,
            projectDir,
            now: Date.now(),
          },
          recallIndexSpawn,
        );
      }
      if (arguments_[1] === "recall") {
        const usage =
          "Usage: recall-cross recall <session-id> [--project-dir <path>] [--seq N | --from-seq N [--to-seq M]]";
        const seqFlag = arguments_.indexOf("--seq");
        const fromFlag = arguments_.indexOf("--from-seq");
        const toFlag = arguments_.indexOf("--to-seq");
        const flagValue = (flag: number): string | undefined =>
          flag >= 0 ? (arguments_[flag + 1] as string | undefined) : undefined;
        if (
          (seqFlag >= 0
            && (flagValue(seqFlag) === undefined || flagValue(seqFlag)?.startsWith("--")))
          || (fromFlag >= 0
            && (flagValue(fromFlag) === undefined || flagValue(fromFlag)?.startsWith("--")))
          || (toFlag >= 0
            && (flagValue(toFlag) === undefined || flagValue(toFlag)?.startsWith("--")))
        ) {
          return { exitCode: 2, output: usage };
        }
        if ((seqFlag >= 0 && (fromFlag >= 0 || toFlag >= 0)) || (toFlag >= 0 && fromFlag < 0)) {
          return { exitCode: 2, output: usage };
        }
        const parseNonNegative = (value: string | undefined): number | null => {
          if (value === undefined) {
            return null;
          }
          const parsed = Number.parseInt(value, 10);
          if (!Number.isInteger(parsed) || parsed < 0) {
            return null;
          }
          return parsed;
        };
        const seq = parseNonNegative(flagValue(seqFlag));
        const fromSeq = parseNonNegative(flagValue(fromFlag));
        const toSeq = parseNonNegative(flagValue(toFlag));
        if (
          (seqFlag >= 0 && seq === null)
          || (fromFlag >= 0 && fromSeq === null)
          || (toFlag >= 0 && toSeq === null)
        ) {
          return { exitCode: 2, output: usage };
        }
        let selection: RecallSelection | null = null;
        if (seq !== null) {
          selection = { kind: "single", seq };
        } else if (fromSeq !== null) {
          selection = { kind: "range", fromSeq, toSeq };
        }
        const rootFlag = arguments_.indexOf("--root");
        if (
          rootFlag >= 0
          && (arguments_[rootFlag + 1] === undefined
            || (arguments_[rootFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output:
              "Usage: recall-cross recall <session-id> [--root <path>] [--project-dir <path>] [--seq N | --from-seq N [--to-seq M]]",
          };
        }
        const root =
          rootFlag >= 0 ? ((arguments_[rootFlag + 1] as string | undefined) ?? null) : null;
        // Redaction policy scope, mirroring `query`: resolution follows the
        // stated project rather than whatever cwd the helper inherited.
        const projectDirFlag = arguments_.indexOf("--project-dir");
        if (
          projectDirFlag >= 0
          && (arguments_[projectDirFlag + 1] === undefined
            || (arguments_[projectDirFlag + 1] as string).startsWith("--"))
        ) {
          return {
            exitCode: 2,
            output:
              "Usage: recall-cross recall <session-id> [--root <path>] [--project-dir <path>] [--seq N | --from-seq N [--to-seq M]]",
          };
        }
        const projectDir =
          projectDirFlag >= 0
            ? ((arguments_[projectDirFlag + 1] as string | undefined) ?? null)
            : null;
        const positional = arguments_.filter(
          (argument, at) =>
            at > 1
            && argument !== "--seq"
            && argument !== "--from-seq"
            && argument !== "--to-seq"
            && argument !== "--root"
            && argument !== "--project-dir"
            && (seqFlag < 0 || (at !== seqFlag && at !== seqFlag + 1))
            && (fromFlag < 0 || (at !== fromFlag && at !== fromFlag + 1))
            && (toFlag < 0 || (at !== toFlag && at !== toFlag + 1))
            && (rootFlag < 0 || (at !== rootFlag && at !== rootFlag + 1))
            && (projectDirFlag < 0 || (at !== projectDirFlag && at !== projectDirFlag + 1)),
        );
        const id = positional[0];
        if (id === undefined || positional.length > 1) {
          return { exitCode: 2, output: usage };
        }
        return yield* recallCrossRecall(
          context,
          id,
          selection,
          root,
          Date.now(),
          projectDir,
          null,
          recallIndexSpawn,
        );
      }
      return {
        exitCode: 2,
        output:
          "Usage: recall-cross index [--root <path>] | recall-cross forget [--harness dsh|opencode|pi] <session-id> | recall-cross query [--harness dsh|opencode|pi|all] <keywords> | recall-cross recall <session-id> [--project-dir <path>] [--seq N | --from-seq N [--to-seq M]]",
      };
    }
    if (arguments_[0] === "install" && arguments_[1] === "deepseek") {
      let withVcc: boolean | null = null;
      let profile: string | null = null;
      let invalid = false;
      const rest = arguments_.slice(2);
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === WITH_VCC || flag === WITHOUT_VCC) {
          if (withVcc !== null) {
            invalid = true;
            break;
          }
          withVcc = flag === WITH_VCC;
        } else if (flag === "--profile" && profile === null) {
          const value = rest[index + 1];
          if (value === undefined || value === "" || value.startsWith("--")) {
            invalid = true;
            break;
          }
          profile = value;
          index += 1;
        } else {
          invalid = true;
          break;
        }
      }
      if (invalid) {
        return {
          exitCode: 2,
          output: `Usage: vcc-brain-helper install deepseek [${WITH_VCC}|${WITHOUT_VCC}] [--profile <name>]`,
        };
      }
      return yield* installDeepSeek(context, withVcc, profile);
    }
    if (
      arguments_.length === 3
      && arguments_[0] === "install"
      && (arguments_[1] === "opencode" || arguments_[1] === "opencode-v2" || arguments_[1] === "pi")
    ) {
      const flag = arguments_[2];
      if (flag !== WITH_VCC && flag !== WITHOUT_VCC) {
        return {
          exitCode: 2,
          output: `Unknown option: ${flag}\n\nUsage: vcc-brain-helper install ${arguments_[1]} [${WITH_VCC}|${WITHOUT_VCC}]`,
        };
      }
      const withVcc = flag === WITH_VCC;
      if (arguments_[1] === "opencode" || arguments_[1] === "opencode-v2") {
        return yield* installOpenCodeV2(context, withVcc);
      }
      return yield* installPi(context, withVcc);
    }
    if (arguments_[0] === "telemetry") {
      if (arguments_[1] !== "harvest") {
        return { exitCode: 2, output: TELEMETRY_USAGE };
      }
      let harness: string | null = null;
      let root: string | null = null;
      let out: string | null = null;
      let invalid = false;
      const rest = arguments_.slice(2);
      for (let index = 0; index < rest.length; index += 2) {
        const flag = rest[index];
        const value = rest[index + 1];
        if (value === undefined || value === "" || value.startsWith("--")) {
          invalid = true;
          break;
        }
        if (flag === "--harness" && harness === null) {
          harness = value;
        } else if (flag === "--root" && root === null) {
          root = value;
        } else if (flag === "--out" && out === null) {
          out = value;
        } else {
          invalid = true;
          break;
        }
      }
      if (
        invalid
        || (harness !== "dsh" && harness !== "opencode" && harness !== "pi")
        || out === null
      ) {
        return { exitCode: 2, output: TELEMETRY_USAGE };
      }
      return yield* telemetryHarvest(context, harness, root, out);
    }

    if (arguments_.length !== 2) {
      return { exitCode: 2, output: HELP };
    }

    const command = `${arguments_[0]} ${arguments_[1]}`;
    switch (command) {
      case "user status":
        return yield* userStatus(context);
      case "user init":
        return yield* userInit(context);
      case "project status":
        return yield* projectStatus(context);
      case "project init":
        return yield* projectInit(context);
      case "index init":
      case "index status":
        return yield* indexInit(context);
      case "index lint":
        return yield* indexLint(context);
      case "index stamp":
        return yield* indexStamp(context);
      case "memory check":
        return yield* memoryCheck(context);
      case "install codex":
        return yield* installCodex(context);
      case "install claude-code":
        return yield* installClaudeCode(context);
      case "install opencode":
      case "install opencode-v2":
        return yield* installOpenCodeV2(context, null);
      case "install pi":
        return yield* installPi(context, null);
      case "user guide":
      case "project guide":
      case "index guide":
        return { exitCode: 0, output: "" };
      default:
        return {
          exitCode: 2,
          output: `Unknown command: ${command}\n\n${HELP}`,
        };
    }
  }).pipe(Effect.catch(error => Effect.succeed(fileFailure(error))));
}
