import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompactionCause } from "@jwitmann/vcc-brain-core/context/compaction";
import { DEFAULT_REDACT_POLICY, type RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";
import { estimateEntryTokens } from "@jwitmann/vcc-brain-core/context/compiler";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { isRecord } from "@jwitmann/vcc-brain-core/utils";

import { rememberPiCheckpointMapping } from "./checkpoint-map.ts";
import { compilePiCompaction, resolvePiCompilerConfig } from "./compaction-compiler.ts";
import type { PiContextManagementConfig } from "./context-config.ts";
import {
  loadPiContextConfig,
  loadPiRedactPolicy,
  piAgentDir,
  piStateRoots,
} from "./context-handler.ts";
import { markPiRefreshPending } from "./refresh.ts";
import {
  clearPiCompactionFailure,
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  piSessionDir,
  piSessionID,
  recordPiCompactionFailure,
  runPiSessionSerialized,
  type PiSessionRuntime,
} from "./session-runtime.ts";

// Pi verbatim compaction: the deterministic instant-compaction path of
// packages/opencode-v2/src/compaction.ts, adapted to the Pi
// `session_before_compact` seam. The host honors a `compaction` hook result
// (`{ summary, firstKeptEntryId, tokensBefore }`, persisted verbatim with
// `fromExtension: true`) on both the manual and automatic paths
// (`agent-session.js`), so no model call runs when the override lands.
//
// The override compiles `preparation.messagesToSummarize` plus the split-turn
// prefix (`turnPrefixMessages`, newer than the summarized range and inside
// the discarded scope; the host only populates it when `isSplitTurn`, so the
// flag gates the append) on top of `preparation.previousSummary`. The host
// precomputed the cut, so the override echoes `firstKeptEntryId` and
// `tokensBefore` unchanged. When compilation abstains (nothing to compile,
// zero entries, or the checkpoint is not smaller than the request), the
// handler returns undefined and the host falls back to its default shaped
// summary — never a broken summary.
//
// Shaped self-requested compactions (triggers.ts `ctx.compact({ ... })`)
// flow through this same seam: when the compiler abstains, the rider
// `customInstructions` still shape the host summary; when the override
// lands, it wins and the instructions are unused.
//
// Receipts distinguish the engines: a session the override fired for is
// tracked until `session_compact`, which records engine "vcc" with the
// re-estimated summary tokens (the summary persisted verbatim, so the
// estimate reproduces the compile-time count). Any other compact — host
// default, abstain fallback, or another extension's override such as
// pi-tuck — records "unknown". The vcc label additionally requires the
// persisted summary to equal the override: under last-wins host merging a
// later handler can clobber ours, and a clobbered override must not be
// mislabeled. Stale tracking self-cleans: entries are consumed by the next
// `session_compact` for the session (equality fails safe to "unknown"),
// dropped by `session_compact_failed`, and cleared on shutdown. When
// context management is disabled the adapter stays fully silent: no
// overrides, no receipts (pending entries are dropped first), no handlers
// firing. Compaction cancellation stays with the host and pi-tuck; VCC
// Brain never cancels and never grows a competing compactor (see pi-tuck
// deferral below).

export type PiCompactionPreparation = {
  readonly firstKeptEntryId?: unknown;
  readonly tokensBefore?: unknown;
  readonly messagesToSummarize?: unknown;
  readonly turnPrefixMessages?: unknown;
  readonly isSplitTurn?: unknown;
  readonly previousSummary?: unknown;
};

export type PiCompactionOverride = {
  readonly summary: string;
  readonly firstKeptEntryId: string;
  readonly tokensBefore: number;
};

// `redactPolicy` scrubs the compiled checkpoint bodies: the summary replaces
// history in the model's view, so it is a model-read boundary. `null` means
// the default policy (scrub on).
export function buildPiCompactionOverride(
  preparation: PiCompactionPreparation,
  redactPolicy: RedactPolicy | null,
): PiCompactionOverride | undefined {
  if (!isRecord(preparation)) return undefined;
  const firstKeptEntryId = preparation.firstKeptEntryId;
  const tokensBefore = preparation.tokensBefore;
  if (typeof firstKeptEntryId !== "string" || firstKeptEntryId.length === 0) return undefined;
  if (typeof tokensBefore !== "number" || !Number.isFinite(tokensBefore) || tokensBefore < 0) {
    return undefined;
  }
  const messages = Array.isArray(preparation.messagesToSummarize)
    ? preparation.messagesToSummarize
    : [];
  const prefix =
    preparation.isSplitTurn === true && Array.isArray(preparation.turnPrefixMessages)
      ? preparation.turnPrefixMessages
      : [];
  const previous = preparation.previousSummary;
  const compiled = compilePiCompaction(
    [...messages, ...prefix],
    typeof previous === "string" ? previous : undefined,
    resolvePiCompilerConfig(redactPolicy),
  );
  if (compiled === undefined) return undefined;
  return { summary: compiled.summary, firstKeptEntryId, tokensBefore };
}

// pi-tuck deferral: the host merges `session_before_compact` results with
// last-wins (a later handler's override silently clobbers an earlier one),
// and pi-tuck owns deterministic compaction on this seam
// (`tuck`/`tuck-incident` plus cancel/override). Returning our override
// alongside pi-tuck would race it, and a clobbered checkpoint would break
// pi-tuck's entryId-based recall. So when pi-tuck is installed (its
// `pi-tuck.json` lives next to the agent settings file) the override stays
// holstered: the handler abstains and Pi compactions keep flowing through
// pi-tuck, observed only as "unknown"-engine receipts. Standalone, the
// override fires and Tier-1 verbatim applies.
export function isPiTuckPresent(homeDir: string | undefined): boolean {
  try {
    return existsSync(join(piAgentDir(homeDir ?? homedir()), "pi-tuck.json"));
  } catch {
    return false;
  }
}

export function piCompactionCause(reason: "manual" | "threshold" | "overflow"): CompactionCause {
  if (reason === "threshold") return "ratio";
  if (reason === "overflow") return "hard-cap";
  return "manual";
}

export function registerPiCompactionShaping(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  pi.on("session_before_compact", async (event, context) => {
    let config: PiContextManagementConfig;
    try {
      config = await loadPiContextConfig(homedir(), undefined);
    } catch {
      return;
    }
    if (!config.enabled) {
      return;
    }
    if (isPiTuckPresent(undefined)) {
      return;
    }
    // There is no mode key: pi-tuck detection above is the only
    // ownership signal.
    const sessionID = piSessionID(context);
    if (sessionID === null) {
      return;
    }
    const sessionDir = piSessionDir(context);
    if (sessionDir === null) {
      return;
    }
    if (!isPiBrainAvailable(runtime, sessionID)) {
      await ensurePiBrainRefusal(runtime, piStateRoots(sessionDir).receiptRoot, sessionID);
      return;
    }
    const preparation =
      (event as { readonly preparation?: PiCompactionPreparation }).preparation ?? {};
    // A broken redact block falls back to the default-on policy: the
    // checkpoint degrades to over-scrubbed, never to raw session content.
    const redactPolicy = await loadPiRedactPolicy().catch(() => DEFAULT_REDACT_POLICY);
    const override = buildPiCompactionOverride(preparation, redactPolicy);
    if (override === undefined) {
      return;
    }
    // Persist the seq→source mapping alongside the verbatim checkpoint so
    // post-cut recall resolves `(seq N)` to the exact original entries.
    // Best-effort: a missing mapping degrades recall to the branch walk,
    // never blocks the override. Serialized per session like any other
    // store write: concurrent compactions must never read-modify-write the
    // map file and assign the same ordinal twice. The generation gate
    // keeps a shutdown from leaking a write into the next session: a
    // stale continuation skips the append instead of mixing generations.
    const generation = runtime.epoch;
    await runPiSessionSerialized(runtime, sessionID, async () => {
      if (generation !== runtime.epoch) {
        return;
      }
      await rememberPiCheckpointMapping(
        sessionDir,
        sessionID,
        (event as { readonly branchEntries?: unknown }).branchEntries,
        {
          firstKeptEntryId: preparation.firstKeptEntryId,
          messagesToSummarize: preparation.messagesToSummarize,
          // Mirror the override's compiled order exactly: the gated prefix
          // rides with the summarized range.
          turnPrefixMessages:
            preparation.isSplitTurn === true ? preparation.turnPrefixMessages : [],
          previousSummary: preparation.previousSummary,
        },
        override.summary,
      );
    });
    runtime.verbatimSummaries.set(sessionID, override.summary);
    return { compaction: override };
  });

  pi.on("session_compact", async (event, context) => {
    let config: PiContextManagementConfig;
    try {
      config = await loadPiContextConfig(homedir(), undefined);
    } catch {
      return;
    }
    const sessionID = piSessionID(context);
    if (sessionID === null) {
      return;
    }
    const sessionDir = piSessionDir(context);
    if (sessionDir === null) {
      return;
    }
    const expected = runtime.verbatimSummaries.get(sessionID);
    runtime.verbatimSummaries.delete(sessionID);
    // A completed compaction (any engine) proves the failed estimate
    // compactable again: clear the failure backoff, disk record first.
    // Keyed bookkeeping, not a feature: runs even when disabled so a
    // disable→compact→enable flap never inherits stale suppression.
    await clearPiCompactionFailure(runtime, piStateRoots(sessionDir).base, sessionID);
    if (!config.enabled) {
      return;
    }
    if (!isPiBrainAvailable(runtime, sessionID)) {
      await ensurePiBrainRefusal(runtime, piStateRoots(sessionDir).receiptRoot, sessionID);
      return;
    }
    const entry = (
      event as {
        readonly compactionEntry?: { readonly summary?: unknown; readonly tokensBefore?: unknown };
      }
    ).compactionEntry;
    const summary = entry?.summary;
    const verbatim = expected !== undefined && expected === summary;
    await appendReceipt(piStateRoots(sessionDir).receiptRoot, sessionID, {
      kind: "compact",
      trigger: piCompactionCause(event.reason),
      at: new Date().toISOString(),
      summarized: Math.max(0, typeof entry?.tokensBefore === "number" ? entry.tokensBefore : 0),
      engine: verbatim ? "vcc" : "unknown",
      summaryTokens: verbatim && typeof summary === "string" ? estimateEntryTokens(summary) : null,
    });
    // The cache flushed by construction: arm the one-shot refresh bypass
    // so the next preamble evaluation re-renders past the estimate floor.
    markPiRefreshPending(runtime, sessionID);
  });

  pi.on("session_compact_failed", async (_event, context) => {
    const sessionID = piSessionID(context);
    if (sessionID === null) {
      return;
    }
    runtime.verbatimSummaries.delete(sessionID);
    // The host reported a failed compaction (error or abort): back off
    // our own requests so we never add a second driver to the host's
    // retry loop. Recorded regardless of the enabled switch — suppression
    // protects the host loop, not our features (a flap off→failed→on must
    // not re-request into an active retry). Skipped when the estimate is
    // unknown: a zero estimate would suppress the first legitimate
    // request. Async dispatch failures surface through this host event
    // too — and `ctx.compact` returns void, so sync throws are the only
    // other failure mode (handled at the dispatch site) — which is why
    // `ctx.compact({ onError })` needs no wiring.
    let usage: number | null;
    try {
      usage = context.getContextUsage()?.tokens ?? null;
    } catch {
      return;
    }
    if (typeof usage !== "number") {
      return;
    }
    const sessionDir = piSessionDir(context);
    if (sessionDir === null) {
      return;
    }
    await recordPiCompactionFailure(runtime, piStateRoots(sessionDir).base, sessionID, usage);
  });
}
