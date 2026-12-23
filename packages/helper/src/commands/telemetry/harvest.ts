import { Effect } from "effect";

import { writeText } from "../../filesystem.ts";
import type { CliContext, CliResult } from "../../utils.ts";
import { harvestDshSessions } from "./dsh.ts";

const MAX_REPORTED_SKIPS = 20;

// Offline `telemetry harvest` command. Writes harvested `cache-step` JSONL
// to an explicit `--out` path (never touching live session logs or adapter
// state) and returns a human summary for stdout via `CliResult`. Per-file
// parse/surface failures are reported in the summary, not thrown.

export const telemetryHarvest = Effect.fn("telemetryHarvest")(function* (
  context: CliContext,
  harness: "dsh",
  root: string | null,
  out: string,
) {
  const sessionsRoot = root ?? `${context.home}/.dsh/sessions`;
  const summary = yield* harvestDshSessions(sessionsRoot);
  const body = summary.receipts.map(receipt => JSON.stringify(receipt)).join("\n");
  yield* writeText(out, body === "" ? "" : `${body}\n`);

  const lines = [
    `Telemetry harvest (${harness})`,
    `Source root: ${sessionsRoot}`,
    `Output file: ${out}`,
    `Files read: ${summary.filesRead}`,
    `Files skipped: ${summary.filesSkipped.length}`,
    `Steps harvested: ${summary.receipts.length}`,
    `Steps skipped: ${summary.stepsSkipped}`,
    `Corrupt lines: ${summary.corruptLines}`,
  ];
  if (summary.filesSkipped.length > 0) {
    lines.push("Skipped files:");
    for (const skip of summary.filesSkipped.slice(0, MAX_REPORTED_SKIPS)) {
      lines.push(`- ${skip.file}: ${skip.reason}`);
    }
    const remaining = summary.filesSkipped.length - MAX_REPORTED_SKIPS;
    if (remaining > 0) lines.push(`... and ${remaining} more`);
  }
  return { exitCode: 0, output: lines.join("\n") } satisfies CliResult;
});
