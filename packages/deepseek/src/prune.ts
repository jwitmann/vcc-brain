import type { PruneReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { dedupDeltaTokens } from "@jwitmann/vcc-brain-core/context/triggers";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import type { ContextManagementConfig } from "./config.ts";
import type { TokenMeterLike } from "./events.ts";
import {
  type DshDeps,
  type DshRuntime,
  FAILED_COMPACTION_COOLDOWN_MS,
  isDshStale,
  type SessionRuntime,
  sessionRuntime,
} from "./runtime.ts";

// Active tool-result pruning on DSH. The adapter never rewrites frozen
// `llm/stream` requests and never appends surface replacement events itself:
// host `toolResultPruner.pruneSession(session)` owns durable pruning via its
// adjacent `compaction/prune` shadow-price and `tool/result` surface replace
// appends. Unlike backend `compactIfNeeded` (which only calls `pruneSession`
// above its own `thresholdRatio`), `pruneSession` itself checks no pressure
// ratio — it replaces every current-surface tool result whose text exceeds
// the host pruner's configured `thresholdChars` (head + marker + tail) and
// converges in one pass. Brain gates it on a deterministic host token-meter
// estimate below compaction pressure.

export type ToolResultPrunerLike = {
  pruneSession(session: unknown): unknown;
};

// Minimum token growth above the last well-formed pass's pre-prune estimate
// required to run `pruneSession` again, so an unchanged surface with nothing
// over `thresholdChars` is not re-scanned on every turn while tokens sit
// above threshold. A non-error compaction cut resets this baseline; failed
// or malformed passes track `lastPruneFailure` instead.
const PRUNE_RETRY_GROWTH_TOKENS = 16_000;

export function isToolResultPrunerLike(value: unknown): value is ToolResultPrunerLike {
  if (typeof value !== "object" || value === null) return false;
  try {
    return typeof (value as { pruneSession?: unknown }).pruneSession === "function";
  } catch {
    return false;
  }
}

function shouldPruneToolResults(
  session: Pick<
    SessionRuntime,
    | "pruneInFlight"
    | "compactionInFlight"
    | "compactNowAttempt"
    | "pendingCompaction"
    | "lastPruneTokens"
    | "lastPruneFailure"
  >,
  config: ContextManagementConfig,
  estimate: number,
  window: number | null,
  now: number,
): boolean {
  if (!config.pruneToolResults) return false;
  if (
    session.pruneInFlight
    || session.compactionInFlight
    || session.compactNowAttempt !== null
    || session.pendingCompaction !== null
  ) {
    return false;
  }
  if (!Number.isFinite(estimate) || estimate <= 0) return false;

  const ratioThreshold =
    window !== null && Number.isFinite(window) && window > 0
      ? Math.floor(window * config.pruneThresholdRatio)
      : 0;
  const threshold = Math.max(config.pruneFloorTokens, ratioThreshold);
  if (estimate < threshold) return false;

  if (
    session.lastPruneTokens !== null
    && estimate - session.lastPruneTokens < PRUNE_RETRY_GROWTH_TOKENS
  ) {
    return false;
  }

  const failure = session.lastPruneFailure;
  if (failure !== null) {
    if (now - failure.at <= FAILED_COMPACTION_COOLDOWN_MS) return false;
    if (estimate - failure.estimate < dedupDeltaTokens(window ?? 0)) return false;
  }
  return true;
}

type PruneTurnEndInput = {
  readonly session: unknown;
  readonly sessionId: string;
  readonly config: ContextManagementConfig;
  readonly pruner: ToolResultPrunerLike | null;
  readonly meter: TokenMeterLike;
  readonly estimate: number;
  readonly window: number | null;
  readonly now: number;
};

type PruneOutcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
type PrunePassResult = { readonly postEstimate: number; readonly receipt: PruneReceipt | null };

function runPruneSession(pruner: ToolResultPrunerLike, session: unknown): PruneOutcome {
  try {
    return { ok: true, value: Reflect.apply(pruner.pruneSession, pruner, [session]) };
  } catch {
    return { ok: false };
  }
}

function measureTotalTokens(meter: TokenMeterLike, session: unknown, fallback: number): number {
  try {
    const measured = meter.measure(session).totalTokens;
    return Number.isFinite(measured) && measured >= 0 ? measured : fallback;
  } catch {
    return fallback;
  }
}

function parsePruneSummary(
  value: unknown,
): { readonly prunedCount: number; readonly charsRemoved: number } | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value.pruned)) return null;
  const charsRemoved = value.charsRemoved;
  if (typeof charsRemoved !== "number" || !Number.isFinite(charsRemoved)) return null;
  return { prunedCount: value.pruned.length, charsRemoved: Math.max(0, charsRemoved) };
}

// Runs one optional synchronous pruning pass and returns the post-pass
// host-measured estimate plus an optional `prune` receipt payload, or null
// when no pass ran. Never awaits and never touches `session.lastEstimate` or
// disk receipts itself: the caller commits trigger state synchronously from
// `postEstimate` first and persists the receipt afterwards, so receipt I/O
// cannot separate measurement from trigger commit. `this` on pruneSession
// stays bound to the pruner instance.
export function maybePruneToolResults(
  input: PruneTurnEndInput,
  deps: DshDeps,
  runtime: DshRuntime,
): PrunePassResult | null {
  if (isDshStale(deps)) return null;
  const pruner = input.pruner;
  if (pruner === null) return null;
  const session = sessionRuntime(runtime, input.sessionId);
  if (!shouldPruneToolResults(session, input.config, input.estimate, input.window, input.now)) {
    return null;
  }

  session.pruneInFlight = true;
  const outcome = runPruneSession(pruner, input.session);
  session.pruneInFlight = false;

  const postEstimate = measureTotalTokens(input.meter, input.session, input.estimate);
  const summary = outcome.ok ? parsePruneSummary(outcome.value) : null;
  if (summary === null) {
    // pruneSession is synchronous and durable per replacement: any replacements
    // committed before a throw remain in the log. Stamp in-memory prune backoff
    // only (never compaction backoff); partial savings flow via `postEstimate`.
    session.lastPruneFailure = { at: input.now, estimate: input.estimate };
    return { postEstimate, receipt: null };
  }

  session.lastPruneFailure = null;
  session.lastPruneTokens = input.estimate;
  if (summary.prunedCount === 0) return { postEstimate, receipt: null };
  return {
    postEstimate,
    receipt: {
      kind: "prune",
      trigger: "threshold",
      at: new Date(input.now).toISOString(),
      tokens: input.estimate,
      removed: Math.max(0, input.estimate - postEstimate),
      pruned: summary.prunedCount,
      charsRemoved: summary.charsRemoved,
    },
  };
}
