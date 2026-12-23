import {
  brainUpdateReminderText,
  evaluateBrainUpdateActivity,
} from "@jwitmann/vcc-brain-core/brain-updates";
import {
  appendReceipt,
  type BrainReminderReceipt,
  type RefreshReceipt,
} from "@jwitmann/vcc-brain-core/context/receipts";
import {
  fingerprintPreamble,
  REFRESH_FLOOR_TOKENS,
} from "@jwitmann/vcc-brain-core/preamble-refresh";

import { loadPiBrainConfigs } from "./brain-config.ts";
import {
  ensurePiBrainRefusal,
  isPiBrainAvailable,
  type PiRefreshSessionState,
  type PiSessionRuntime,
  piSessionRefreshState,
  setPiBrainAvailable,
} from "./session-runtime.ts";

export type { PiRefreshSessionState };

// Pi preamble refresh + brain-update reminder, evaluated per `context`
// event after trim, mirroring the opencode-v2 preamble hook order
// (refresh, then the brain-update nudge on the resulting content).
//
// Pi deviations (documented, not drift):
// - No generation counter exists on this host, so the opencode
//   isCurrent/isBrainAvailable guards have no counterpart: config gates
//   are the only staleness protection. A project-config reload landing
//   mid-evaluation cannot corrupt state because each evaluation is local.
// - The host exposes no prompt-cache report to extensions, so the
//   cold-cache gate is always passed (core `isCacheCold(null)` is true by
//   construction). The estimate floor still applies: no refresh below
//   REFRESH_FLOOR_TOKENS unless a compaction just ran.
// - The estimate is the host-reported context size (`getContextUsage`),
//   not a tokenizer pass: Pi already reports tokens, so no extra pass is
//   needed. A null/unknown size skips refresh unless post-compaction.
// - Completed-tool-call counting is Pi-shaped: assistant `toolCall`
//   parts paired with `toolResult` messages by ID (errors count, as in
//   core). Calls to the adapter's own `vcc-brain-*` tools are excluded,
//   the Pi analog of core's helper-namespace exclusion.
// - A post-compaction fingerprint move bypasses the floor gate exactly
//   once: `session_compact` arms the pending flag, the next evaluation
//   consumes it. Compaction flushes the cache by construction, so the
//   floor has nothing left to protect on that first evaluation.

export function markPiRefreshPending(runtime: PiSessionRuntime, sessionID: string): void {
  piSessionRefreshState(runtime, sessionID).refreshPending = true;
}

const PI_OWN_TOOL_PREFIX = "vcc-brain-";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// One completed unit of tool work: an assistant `toolCall` part with a
// `toolResult` message carrying the same ID. Mirrors the core rule —
// error results count, unpaired calls do not — minus the part model.
// Own-tool calls are excluded on both sides by ID: Pi `toolResult`
// messages carry no tool name, so the assistant-side names seed the
// exclusion set first (a reused ID can never pair a foreign call with
// an own-tool result).
export function countPiCompletedToolCalls(messages: readonly unknown[]): number {
  const ownCallIDs = new Set<string>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "toolCall") continue;
      if (typeof part.id !== "string" || part.id === "") continue;
      if (typeof part.name === "string" && part.name.startsWith(PI_OWN_TOOL_PREFIX)) {
        ownCallIDs.add(part.id);
      }
    }
  }
  const resultIDs = new Set<string>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "toolResult") continue;
    if (typeof message.toolCallId !== "string" || message.toolCallId === "") continue;
    if (ownCallIDs.has(message.toolCallId)) continue;
    resultIDs.add(message.toolCallId);
  }
  if (resultIDs.size === 0) return 0;
  const completed = new Set<string>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "toolCall") continue;
      if (typeof part.id !== "string" || part.id === "" || !resultIDs.has(part.id)) continue;
      if (typeof part.name === "string" && part.name.startsWith(PI_OWN_TOOL_PREFIX)) continue;
      completed.add(part.id);
    }
  }
  return completed.size;
}

export type PiRefreshOptions = {
  readonly sessionID: string;
  readonly receiptRoot: string;
  readonly projectDirectory: string;
  readonly homeDirectory: string;
  readonly messages: readonly unknown[];
  readonly usageTokens: number | null;
  readonly baseContent: string;
  // Per-agent maintenance switch: the resolved policy decides whether this
  // agent receives the brain-update reminder; the feature switch decides
  // whether reminders run at all.
  readonly maintenance: boolean;
  readonly renderFresh: () => Promise<{
    readonly loaded: boolean;
    readonly initialized: boolean;
    readonly text: string;
  }>;
};

// Refresh-then-remind over one `context` event. Returns the preamble text
// to prepend, whether it came from a successful fresh render, and the
// cacheable base: the fresh render WITHOUT the ephemeral reminder. A
// refresh that fires together with a reminder must not bake the one-shot
// reminder into the cached stable preamble (H7). Best-effort: any failure
// keeps the base content. Callers must only promote `cacheable` to a
// cached `loaded` preamble when `refreshed` is true: a reminder-only
// append over a failed base render must never flip the cached loaded flag.
export async function maybeRefreshPiPreambleAndRemind(
  options: PiRefreshOptions,
  runtime: PiSessionRuntime,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<{ readonly content: string; readonly refreshed: boolean; readonly cacheable: string }> {
  const baseContent = options.baseContent;
  const base = { content: baseContent, refreshed: false, cacheable: baseContent };
  let configs: Awaited<ReturnType<typeof loadPiBrainConfigs>>;
  try {
    configs = await loadPiBrainConfigs(options.projectDirectory, loadBlock);
  } catch {
    return base;
  }
  if (!configs.brainUpdates.enabled && !configs.preambleRefresh.enabled) {
    return base;
  }
  const state = piSessionRefreshState(runtime, options.sessionID);
  // The one-shot post-compaction bypass is consumed on every evaluation
  // while either feature is on, even when the Brain is unavailable below:
  // a compaction must not grant a stale bypass to a much later evaluation.
  const postCompaction = state.refreshPending;
  state.refreshPending = false;
  if (!isPiBrainAvailable(runtime, options.sessionID)) {
    await ensurePiBrainRefusal(runtime, options.receiptRoot, options.sessionID);
    return base;
  }
  const fingerprinted = await fingerprintPreamble(
    options.projectDirectory,
    options.homeDirectory,
    configs.redact,
  );
  if (!fingerprinted.ok) {
    // The Brain cannot even be fingerprinted: fail closed from here even
    // though the cached preamble still claims otherwise. The next context
    // event re-derives availability from its own render.
    setPiBrainAvailable(runtime, options.sessionID, false);
    return base;
  }
  const fingerprint = fingerprinted.value;

  let content = options.baseContent;
  let refreshed = false;
  // The fresh render before the reminder append: this is what a caller may
  // cache. The reminder below is a one-shot nudge for this request only.
  let freshBase = options.baseContent;
  if (configs.preambleRefresh.enabled) {
    const outcome = await maybeRefreshPiPreamble(
      options,
      runtime,
      state,
      fingerprint,
      postCompaction,
      content,
    );
    content = outcome.content;
    refreshed = outcome.refreshed;
    if (refreshed) {
      freshBase = content;
    }
  } else if (state.fingerprint === null) {
    // Refresh is off but the reminder still needs a baseline: seed it
    // from the first observation without rendering. The bypass stays
    // consumed (cleared above): seeding must not preserve a stale
    // post-compaction bypass for a later real refresh.
    state.fingerprint = fingerprint;
  }
  if (configs.brainUpdates.enabled && options.maintenance) {
    // The reminder measures against the last rendered era, not the fresh
    // fingerprint: when refresh defers below the floor, the era has not
    // advanced (state.fingerprint is untouched above), so work keeps
    // accumulating instead of re-baselining every sub-floor event forever.
    // On a real refresh or the seeding pass the two are identical.
    content = await maybeAppendPiBrainUpdateReminder(
      options,
      state,
      state.fingerprint ?? fingerprint,
      configs.brainUpdates.toolCallThreshold,
      content,
    );
  }
  return { content, refreshed, cacheable: freshBase };
}

async function maybeRefreshPiPreamble(
  options: PiRefreshOptions,
  runtime: PiSessionRuntime,
  state: PiRefreshSessionState,
  fingerprint: string,
  postCompaction: boolean,
  baseContent: string,
): Promise<{ readonly content: string; readonly refreshed: boolean }> {
  const base = { content: baseContent, refreshed: false };
  if (state.fingerprint === null) {
    state.fingerprint = fingerprint;
    return base;
  }
  if (fingerprint === state.fingerprint) {
    return base;
  }
  const size = options.usageTokens;
  if (!postCompaction && (size === null || size < REFRESH_FLOOR_TOKENS)) {
    return base;
  }
  let fresh: Awaited<ReturnType<typeof options.renderFresh>>;
  try {
    fresh = await options.renderFresh();
  } catch {
    return base;
  }
  if (!fresh.loaded) {
    // The render attempt just proved the Brain unreadable: fail closed
    // from here even though the cached preamble still claims otherwise.
    // The next context event re-derives availability from its own render.
    setPiBrainAvailable(runtime, options.sessionID, false);
    return base;
  }
  const receipt: RefreshReceipt = {
    kind: "refresh",
    reason: postCompaction ? "post-compaction" : "brain-changed",
    at: new Date().toISOString(),
  };
  // The era advances only with its audit: a failed receipt write must not
  // orphan a refresh (no retry would ever fire, and the reminder baseline
  // below would already have moved on).
  const written = await appendReceipt(options.receiptRoot, options.sessionID, receipt);
  if (!written.ok) {
    return base;
  }
  state.fingerprint = fingerprint;
  return { content: fresh.text, refreshed: true };
}

async function maybeAppendPiBrainUpdateReminder(
  options: PiRefreshOptions,
  state: PiRefreshSessionState,
  fingerprint: string,
  toolCallThreshold: number,
  content: string,
): Promise<string> {
  const decision = evaluateBrainUpdateActivity(
    state.activity,
    fingerprint,
    countPiCompletedToolCalls(options.messages),
    toolCallThreshold,
  );
  state.activity = decision.state;
  if (!decision.crossed) {
    return content;
  }
  const receipt: BrainReminderReceipt = {
    kind: "brain-reminder",
    at: new Date().toISOString(),
    threshold: toolCallThreshold,
    completedSinceBaseline: decision.completedSinceBaseline,
  };
  await appendReceipt(options.receiptRoot, options.sessionID, receipt);
  return `${content}\n\n${brainUpdateReminderText(toolCallThreshold)}`;
}
