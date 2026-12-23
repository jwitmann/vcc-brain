import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { failure, hasNodeErrorCode, isRecord, type Result, success } from "../utils.ts";
import type { CompactionCause } from "./compaction.ts";
import { isSafePathSegment } from "./store.ts";

// Receipt log: one JSON line per recorded event under
// <root>/<sessionID>.log, append-only, plain text. The caller supplies the
// root (the adapter passes `~/.vcc-brain/state/context-log` (legacy `~/.operator/state/` also checked)) and the timestamp;
// failures and refusals are recorded in the same file, never silent.
// Only `refusal`, `trim`, and non-manual `compact` seed hydration state;
// `prune`, `refresh`, `brain-reminder`, and `cache-step` never seed it.

export type ReceiptLogError = {
  readonly path: string;
  readonly cause: unknown;
};

export type TrimReceipt = {
  readonly kind: "trim";
  readonly trigger: "ratio" | "hard-cap";
  readonly at: string;
  // Pre-trim context estimate (hydration seeds fired markers from this).
  readonly tokens: number;
  // Total tokens removed across all replacements applied in this request.
  readonly removed: number;
  // Count of replaced parts in this outbound request (fresh and re-trimmed).
  readonly omissions: number;
};

// DSH active tool-result pruning via host toolResultPruner.pruneSession
// (no Brain omission store or `read_omitted` handle — originals stay in the
// durable session log addressable by `event.seq`). Written only when at least
// one tool result was replaced; never seeds compaction `triggerState.fired`.
export type PruneReceipt = {
  readonly kind: "prune";
  readonly trigger: "threshold";
  readonly at: string;
  // Pre-prune context estimate measured by the host meter.
  readonly tokens: number;
  // Host-meter token reduction from pre-prune to post-prune measurement.
  readonly removed: number;
  // Tool-result replacements applied by host toolResultPruner.pruneSession.
  readonly pruned: number;
  // Unicode code points removed across replacements (reported by host pruner).
  readonly charsRemoved: number;
};

export type CompactReceipt = {
  readonly kind: "compact";
  readonly trigger: CompactionCause;
  readonly at: string;
  readonly summarized: number;
  // Attribution of which engine produced the replacement history: VCC
  // compiler backends ("vcc", e.g. dsh-compaction-vcc on DSH, Pi's interim
  // override, or historical OpenCode override logs), prompt-shaped host
  // summarization ("shaped"), or an unattributed backend ("unknown").
  // Old logs predate the field and still validate.
  readonly engine: "vcc" | "shaped" | "unknown";
  // Estimated tokens of the replacement summary, or null when the adapter
  // never sees it (shaped path: the host model summarizes; DSH: the backend
  // compiles internally).
  readonly summaryTokens: number | null;
};

// Recorded when the preamble re-renders mid-session: the Brain changed on
// disk and the provider cache was cold — or a compaction just flushed it,
// in which case the fingerprint move alone suffices.
export type RefreshReceipt = {
  readonly kind: "refresh";
  readonly reason: "brain-changed" | "post-compaction";
  readonly at: string;
};

// Recorded when context management refuses to engage (for example the Brain
// is unavailable); the feature stays off and the reason is auditable.
export type RefusalReceipt = {
  readonly kind: "refusal";
  readonly at: string;
  readonly reason: string;
};

// Recorded when the Brain-update nudge fires: one per fingerprint era, at
// most. Joined positionally to the next brain-changed refresh in the same
// session log, it measures whether reminders produce Brain edits (moved vs
// unanswered, plus lag from the `at` timestamps). Log-only: reminder text,
// threshold, and once-per-era quiet are unchanged.
export type BrainReminderReceipt = {
  readonly kind: "brain-reminder";
  readonly at: string;
  readonly threshold: number;
  readonly completedSinceBaseline: number;
};

// Log-only per-step cache/cost observation (`source: "live"` from adapter hooks
// or `"history"` from offline session harvesters). Never influences trim,
// refresh, pruning, compaction, or hydration. Explicit nulls, no optional fields:
// `cacheRead`/`cacheWrite` null means provider/host did not report them (0 is a
// reported miss); `costUsd` null means host reported no USD cost (for example
// DSH); `modelKey` is `provider/model` or null; `seq` is host log sequence or
// null; `toolsChanged` is null when tools are unknown on either side; on the
// first recorded step of a session `msSincePrevStep` is null and
// `sameModel`/`systemChanged`/`toolsChanged` are false with
// `prefixCommonTokensEst` 0. `msSincePrevStep` compares against the previous
// recorded step and is clamped at 0.
export type CacheStepReceipt = {
  readonly kind: "cache-step";
  readonly harness: "opencode" | "dsh" | "pi";
  readonly source: "live" | "history";
  readonly sessionId: string;
  readonly seq: number | null;
  readonly at: string;
  readonly endedAtMs: number;
  readonly modelKey: string | null;
  readonly input: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly costUsd: number | null;
  readonly sameModel: boolean;
  readonly systemChanged: boolean;
  readonly toolsChanged: boolean | null;
  readonly prefixCommonTokensEst: number;
  readonly prefixTotalTokensEst: number;
  readonly msSincePrevStep: number | null;
  readonly cacheTtlMs: number | null;
};

export type ContextReceipt =
  | TrimReceipt
  | PruneReceipt
  | CompactReceipt
  | RefreshReceipt
  | RefusalReceipt
  | BrainReminderReceipt
  | CacheStepReceipt;

export async function appendReceipt(
  root: string,
  sessionID: string,
  receipt: ContextReceipt,
): Promise<Result<void, ReceiptLogError>> {
  const path = join(root, `${sessionID}.log`);
  if (!isSafePathSegment(sessionID)) {
    return failure({ path, cause: new Error("Unsafe path segment") });
  }

  try {
    await mkdir(root, { recursive: true });
    await appendFile(path, `${JSON.stringify(receipt)}\n`, "utf8");
  } catch (cause) {
    return failure({ path, cause });
  }

  return success(undefined);
}

export async function readReceipts(
  root: string,
  sessionID: string,
): Promise<Result<readonly ContextReceipt[], ReceiptLogError>> {
  const path = join(root, `${sessionID}.log`);
  if (!isSafePathSegment(sessionID)) {
    return failure({ path, cause: new Error("Unsafe path segment") });
  }

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    return hasNodeErrorCode(cause, "ENOENT") ? success([]) : failure({ path, cause });
  }

  const receipts: ContextReceipt[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isContextReceipt(parsed)) {
        receipts.push(parsed);
      }
    } catch {
      // Skip malformed line.
    }
  }

  return success(receipts);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableNonNegative(value: unknown): value is number | null {
  return value === null || isNonNegativeFinite(value);
}

export function isCacheStepReceipt(value: unknown): value is CacheStepReceipt {
  if (!isRecord(value) || value.kind !== "cache-step") return false;
  return (
    (value.harness === "opencode" || value.harness === "dsh" || value.harness === "pi")
    && (value.source === "live" || value.source === "history")
    && typeof value.sessionId === "string"
    && value.sessionId.length > 0
    && (value.seq === null
      || (typeof value.seq === "number" && Number.isSafeInteger(value.seq) && value.seq >= 0))
    && typeof value.at === "string"
    && value.at.length > 0
    && typeof value.endedAtMs === "number"
    && Number.isFinite(value.endedAtMs)
    && (value.modelKey === null || typeof value.modelKey === "string")
    && isNonNegativeFinite(value.input)
    && isNullableNonNegative(value.cacheRead)
    && isNullableNonNegative(value.cacheWrite)
    && isNullableNonNegative(value.costUsd)
    && typeof value.sameModel === "boolean"
    && typeof value.systemChanged === "boolean"
    && (value.toolsChanged === null || typeof value.toolsChanged === "boolean")
    && isNonNegativeFinite(value.prefixCommonTokensEst)
    && isNonNegativeFinite(value.prefixTotalTokensEst)
    && isNullableNonNegative(value.msSincePrevStep)
    && isNullableNonNegative(value.cacheTtlMs)
  );
}

function isContextReceipt(value: unknown): value is ContextReceipt {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }

  const kind = value.kind;
  if (kind === "cache-step") {
    return isCacheStepReceipt(value);
  }
  if (kind === "trim") {
    return "trigger" in value && "at" in value && "tokens" in value && "removed" in value;
  }
  if (kind === "prune") {
    return (
      "trigger" in value
      && "at" in value
      && "tokens" in value
      && "removed" in value
      && "pruned" in value
      && "charsRemoved" in value
    );
  }
  if (kind === "compact") {
    return "trigger" in value && "at" in value && "summarized" in value;
  }
  if (kind === "refresh") {
    return "reason" in value && "at" in value;
  }
  if (kind === "brain-reminder") {
    return "at" in value && "threshold" in value && "completedSinceBaseline" in value;
  }
  return kind === "refusal" && "at" in value && "reason" in value;
}
