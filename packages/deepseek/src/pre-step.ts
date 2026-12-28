import type { Context } from "@deepseek-ai/cordis";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { TriggerKind } from "@jwitmann/vcc-brain-core/context/triggers";
import type { ContextManagementConfig } from "./config.ts";
import {
  type DshDeps,
  type DshRuntime,
  type SessionRuntime,
  isDshStale,
  PENDING_CAUSE_TTL_MS,
  persistCompactionFailure,
  sessionRuntime,
  shouldSuppressCompactionRequest,
} from "./runtime.ts";

// Intent dispatch after `turn/end` stashing. DSH offers no anytime
// admission: `compactNow` outside an idle window throws `busy` (proven live),
// so the turn/end observer only stashes intent. Pressure causes (`ratio`,
// `hard-cap`) run on `agent/pre-step` via `compactIfNeeded` (mid-loop step
// boundary, same hook the backend's own pressure path uses) or idle
// `compactIfNeeded`. `task-complete` (`compactOnComplete`) runs ONLY from
// the idle `agent/status` listener via `compactNow` — an explicit idle
// forced compaction below backend pressure thresholds, shaped/compiled by
// whichever backend owns `ctx.compaction` — never mid-loop. Single-flight
// per session, failure backoff consulted before every attempt. When
// `compactNow` is unavailable (or no compaction service resolves), the idle
// caller's last resort drives `/compact` via `commands.execute` (which also
// calls `compactNow` inside the command's own scope).

export type CompactionService = {
  compactIfNeeded(agent: unknown, trigger: "pressure", signal: AbortSignal): Promise<unknown>;
};

export type CommandExecution = {
  readonly result: {
    readonly kind: string;
    // Outcome text from the host command (always present on real host results;
    // optional on structural test mocks).
    readonly text?: string;
    // Present on a committed `/compact` success (`result.summarySeq`).
    readonly sourceEventSeq?: number;
  };
};

export type CommandsService = {
  execute(
    agent: unknown,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<CommandExecution | undefined>;
};

export type PreStepDeps = DshDeps & {
  readonly config: ContextManagementConfig;
  // Resolved per enforcement attempt, not cached: the backend starts on
  // first use, so an early miss must not pin the failure. A miss skips
  // backend compaction and leaves the stash for fallback or later retry.
  readonly compaction?: CompactionService;
  readonly compactionForAgent?: (agent: unknown) => CompactionService | null;
  // Optional task-complete engine-affinity resolver (wired in index.ts):
  // distinguishes an agent/preset-owned engine from a preset still waiting on
  // its isolate compaction service and from a preset that intentionally
  // mounts no compaction engine (where root engine borrowing is disallowed).
  readonly taskCompleteCompactionForAgent?: (
    agent: unknown,
  ) => Promise<TaskCompleteCompactionResolution>;
  // Idle-only last-resort fallback when no compaction service resolves or
  // task-complete service lacks compactNow: drives `/compact` through the
  // host command dispatch. Absent leaves the stash intact for a later attempt.
  readonly commands?: CommandsService;
  readonly commandsForAgent?: (agent: unknown) => CommandsService | null;
  // Optional per-project override: resolves the effective block for an
  // agent project. Absent = profile block (pre-override behavior).
  readonly resolveConfig?: (projectDirectory: string) => Promise<ContextManagementConfig>;
};

export type TaskCompleteCompactionResolution =
  | { readonly kind: "service"; readonly service: CompactionService }
  | { readonly kind: "service-not-ready" }
  | { readonly kind: "no-preset-engine" }
  | { readonly kind: "fallback" };

// Identifies `dsh-compaction-vcc` by its declared public static property
// `InstantCompactionEngine.SETTINGS_NAMESPACE === "compaction-vcc"` on the
// service's constructor — never a module path, folder name, or file read.
// Total predicate: never throws on null prototypes, null `constructor`,
// hostile getters, or Proxy traps.
export function isDshVccCompactionService(service: unknown): boolean {
  if (typeof service !== "object" || service === null) return false;
  try {
    const serviceConstructor = (service as { constructor?: { SETTINGS_NAMESPACE?: unknown } })
      .constructor;
    if (
      serviceConstructor === null
      || (typeof serviceConstructor !== "function" && typeof serviceConstructor !== "object")
    ) {
      return false;
    }
    return (
      (serviceConstructor as { SETTINGS_NAMESPACE?: unknown }).SETTINGS_NAMESPACE
      === "compaction-vcc"
    );
  } catch {
    return false;
  }
}

type CompactNowMethod = (
  agent: unknown,
  signal: AbortSignal,
  sourceCommandId: string | undefined,
) => Promise<unknown>;

function resolveCompactNow(service: CompactionService): CompactNowMethod | null {
  const candidate = (service as unknown as { compactNow?: unknown }).compactNow;
  if (typeof candidate !== "function") return null;
  return (agent, signal, sourceCommandId) =>
    Reflect.apply(candidate, service, [agent, signal, sourceCommandId]) as Promise<unknown>;
}

// `ManualCompactionError` codes (`dsh-compaction`): "busy", "cancelled",
// "changed", "summary", "commit", "persistence". Only busy/cancelled (or an
// aborted signal) are non-fault aborts rather than compaction failures.
function isNonFaultCompactionAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === "busy" || code === "cancelled";
}

function isBusyCompactionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { code?: unknown }).code === "busy";
}

// Deterministic non-shrink refusal from the compaction engine (wrapped
// ManualCompactionError code "summary" with the shrink-guard rejection on its
// cause chain). Other "summary" errors remain operational faults.
const NON_SHRINK_REASON = "compiled checkpoint is not smaller than the shadowed content";

function isNonShrinkCompactionRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code !== "summary") return false;
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (
    let depth = 0;
    depth < 8 && typeof current === "object" && current !== null && !seen.has(current);
    depth += 1
  ) {
    seen.add(current);
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string" && message.includes(NON_SHRINK_REASON)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// Clears a stashed `fired` stamp only while it still belongs to this attempt,
// so a newer turn's stamp is never clobbered by a late failure.
function clearFiredIfCurrent(session: SessionRuntime, cause: TriggerKind, estimate: number): void {
  if (session.triggerState.fired[cause] !== estimate) return;
  const fired = { ...session.triggerState.fired };
  delete fired[cause];
  session.triggerState = { fired };
}

// Clears only the stash owned by this attempt — a newer turn/end stashed
// while the attempt awaited keeps its own intent.
function clearPendingCompactionIfCurrent(
  session: SessionRuntime,
  pending: NonNullable<SessionRuntime["pendingCompaction"]>,
): void {
  if (session.pendingCompaction === pending) session.pendingCompaction = null;
}

// Deletes the pending cause only when it is still the entry recorded for
// this attempt's clock tick — never clobbers a newer attempt's cause, and
// no-ops once handleCompactionEnd already consumed it.
function clearPendingCauseIfCurrent(runtime: DshRuntime, sessionId: string, at: number): void {
  const current = runtime.pendingCauses.get(sessionId);
  if (current !== undefined && current.at === at) runtime.pendingCauses.delete(sessionId);
}

export function registerLoopEnforcement(
  context: Context,
  deps: PreStepDeps,
  runtime: DshRuntime,
): void {
  context.on(
    "agent/pre-step",
    async (
      payload: { readonly agent: unknown; readonly signal: AbortSignal },
      next: () => Promise<PreStepDecision>,
    ): Promise<PreStepDecision> => {
      // Observe backend identity on the very first model step of a session,
      // before any cut has had a chance to emit compaction/summary.
      // Best-effort and guarded so it can never reject the host waterfall.
      try {
        const service = deps.compactionForAgent?.(payload.agent) ?? deps.compaction ?? null;
        const sessionId = readSessionId(payload.agent);
        if (sessionId !== null && isDshVccCompactionService(service)) {
          sessionRuntime(runtime, sessionId).vccBackendSeen = true;
        }
      } catch {
        // Backend observation never blocks a model step.
      }
      const effective = await effectiveContextConfig(deps, payload.agent);
      if (!effective.enabled) return next();
      await maybeEnforceCompaction(payload, { ...deps, config: effective }, runtime, Date.now(), {
        isIdleCaller: false,
      }).catch(() => undefined);
      return next();
    },
  );
  // Idle-timed `task-complete` dispatch: `compactNow` refuses mid-loop
  // agents, so it runs here when the driver is down. Awaits the session's
  // in-flight `turn/end` trigger stash (tracked by events.ts) so it reads
  // the settled `pendingCompaction` rather than racing the detached async
  // listener. Never throws into the host; missed shapes simply no-op.
  context.on("agent/status", (payload: unknown) => {
    void (async () => {
      try {
        const update = readStatusUpdate(payload);
        if (update.agent === null || update.status !== "idle") return;
        const sessionId = readSessionId(update.agent);
        if (sessionId === null) return;
        const inFlight = sessionRuntime(runtime, sessionId).triggerStashInFlight;
        if (inFlight !== null) await inFlight;
        const effective = await effectiveContextConfig(deps, update.agent);
        if (!effective.enabled) return;
        await maybeEnforceCompaction(
          { agent: update.agent, signal: new AbortController().signal },
          { ...deps, config: effective },
          runtime,
          Date.now(),
          { isIdleCaller: true },
        ).catch(() => undefined);
      } catch {
        // Never break the host for enforcement.
      }
    })();
  });
}

// Effective block for this agent's project. Never rejects: IO failures
// fall back to the profile block.
async function effectiveContextConfig(
  deps: PreStepDeps,
  agent: unknown,
): Promise<ContextManagementConfig> {
  if (deps.resolveConfig === undefined) return deps.config;
  try {
    return await deps.resolveConfig(readAgentCwd(agent));
  } catch {
    return deps.config;
  }
}

function readAgentCwd(agent: unknown): string {
  if (typeof agent !== "object" || agent === null) return process.cwd();
  const session = (agent as Record<string, unknown>).session;
  if (typeof session !== "object" || session === null) return process.cwd();
  const header = (session as Record<string, unknown>).header;
  if (typeof header !== "object" || header === null) return process.cwd();
  const cwd = (header as Record<string, unknown>).cwd;
  return typeof cwd === "string" ? cwd : process.cwd();
}

// Exported for tests. Callers pass the clock explicitly (no default args).
// `task-complete` enforces only for `isIdleCaller: true` (via `compactNow`
// first, then `/compact` fallback when unavailable); pressure `request`
// causes run via `compactIfNeeded` for both callers and `/compact` only at idle.
export async function maybeEnforceCompaction(
  payload: unknown,
  deps: PreStepDeps,
  runtime: DshRuntime,
  now: number,
  options: { readonly isIdleCaller: boolean },
): Promise<boolean> {
  if (isDshStale(deps)) return false;
  const agent = readAgent(payload);
  const signal = readSignal(payload);
  if (agent === null || signal === null || signal.aborted) return false;
  const sessionId = readSessionId(agent);
  if (sessionId === null) return false;

  // Services resolve per attempt and are never pinned: a miss leaves the
  // stash untouched so the next step retries (self-healing once the backend
  // starts). Only a real attempt clears intent; TTL expiry is time-based
  // hygiene. The shared gates run before either service resolves so both
  // paths stay under the same single-flight, availability, and backoff
  // discipline.
  const session = sessionRuntime(runtime, sessionId);
  const pending = session.pendingCompaction;
  if (pending === null) return false;
  if (now - pending.at > PENDING_CAUSE_TTL_MS) {
    session.pendingCompaction = null;
    return false;
  }
  if (session.compactionInFlight) return false;
  if (!deps.isBrainAvailable(sessionId)) return false;
  // Failure backoff is consulted at dispatch, not only at stash time: a
  // host-reported failure between the stash and this step suppresses the
  // re-request until the cooldown passes and real growth resumes.
  if (shouldSuppressCompactionRequest(session, pending.estimate, session.contextWindow ?? 0, now)) {
    return false;
  }
  // Never compact `task-complete` mid-loop: leave the non-expired stash for
  // the idle listener without calling compactIfNeeded or compactNow.
  if (pending.cause === "task-complete" && !options.isIdleCaller) {
    return false;
  }

  // The cause is recorded at this dispatch site before the attempt: the
  // receipt is written when `compaction/end` lands, which can precede the
  // attempt's own resolution. `handleCompactionEnd` consumes it synchronously
  // on receipt (even when disabled or failed); `clearPendingCauseIfCurrent`
  // cleans every no-receipt path by exact `at === now` match.
  // The outstanding-request guard keeps one in-flight attempt per session.
  session.compactionInFlight = true;
  try {
    let policy: TaskCompleteCompactionResolution | null = null;
    if (pending.cause === "task-complete" && deps.taskCompleteCompactionForAgent !== undefined) {
      try {
        policy = await deps.taskCompleteCompactionForAgent(agent);
      } catch {
        // Policy lookup failure is not a compaction fault: never arm failure
        // backoff for it; fall back to the legacy resolution below.
        policy = null;
      }
      if (isDshStale(deps)) return false;
    }
    if (policy?.kind === "no-preset-engine") {
      // Preset intentionally mounts no compaction engine: never borrow the
      // root engine (or drive host `/compact` against it) and drop the
      // unenforceable intent plus its stash-time `fired` stamp.
      clearFiredIfCurrent(session, pending.cause, pending.estimate);
      clearPendingCompactionIfCurrent(session, pending);
      return false;
    }
    if (policy?.kind === "service-not-ready") {
      // Preset mounts a compaction engine whose isolate service has not
      // resolved yet: keep the non-expired stash for a later idle transition.
      return false;
    }
    const compaction =
      policy?.kind === "service"
        ? policy.service
        : (deps.compactionForAgent?.(agent) ?? deps.compaction ?? null);
    if (isDshVccCompactionService(compaction)) session.vccBackendSeen = true;

    if (pending.cause === "task-complete") {
      const compactNow = compaction !== null ? resolveCompactNow(compaction) : null;
      if (compactNow !== null) {
        runtime.pendingCauses.set(sessionId, {
          cause: pending.cause,
          estimate: pending.estimate,
          at: now,
        });
        const compactNowAttempt = { errorEndSeen: false };
        session.compactNowAttempt = compactNowAttempt;
        let result: unknown;
        try {
          result = await compactNow(agent, signal, undefined);
        } catch (error) {
          if (isDshStale(deps)) return false;
          // Real faults rethrow to outer catch (arms failure backoff once;
          // handleCompactionEnd deferred it for this attempt). Non-fault
          // aborts record no backoff here either — handleCompactionEnd
          // delegated any error end event from this attempt to us.
          if (!isNonFaultCompactionAbort(error, signal)) {
            if (!isNonShrinkCompactionRefusal(error)) throw error;
            // Deterministic non-shrink refusal is a span-economics no-op, not
            // a failure: clear intent without arming failure backoff. Keeping
            // the stash-time `fired` stamp bounds live retries via Core dedup
            // until real growth returns (hydrated processes re-check once and
            // re-stamp on a repeat refusal).
            clearPendingCauseIfCurrent(runtime, sessionId, now);
            clearPendingCompactionIfCurrent(session, pending);
            return false;
          }
          // Non-fault cancel/refusal (busy or cancelled, or signal aborted):
          // never arm failure backoff. Only busy without outer abort keeps
          // the non-expired stash for the next idle transition.
          clearPendingCauseIfCurrent(runtime, sessionId, now);
          if (!isBusyCompactionError(error) || signal.aborted) {
            clearPendingCompactionIfCurrent(session, pending);
          }
          return false;
        } finally {
          if (session.compactNowAttempt === compactNowAttempt) {
            session.compactNowAttempt = null;
          }
        }
        if (isDshStale(deps)) return false;
        if (compactNowAttempt.errorEndSeen) {
          // Defensive: an error compaction/end arrived (delegated to us by
          // handleCompactionEnd) yet compactNow resolved instead of
          // rejecting — route to outer catch so fault backoff is not lost.
          throw new Error("Compaction reported error compaction/end without rejecting");
        }
        // Non-null result committed a cut; null means no compactable range
        // (not a failure). Clear stash and any unconsumed cause without
        // touching failure backoff.
        clearPendingCauseIfCurrent(runtime, sessionId, now);
        clearPendingCompactionIfCurrent(session, pending);
        return result !== null;
      }
      // `compactNow` unavailable on service: fall through past the pressure
      // block (via else-if below) to the idle-only `/compact` command fallback
      // (which calls compactNow in command scope).
    } else if (compaction !== null) {
      runtime.pendingCauses.set(sessionId, {
        cause: pending.cause,
        estimate: pending.estimate,
        at: now,
      });
      const result = await compaction.compactIfNeeded(agent, "pressure", signal);
      if (isDshStale(deps)) return false;
      clearPendingCauseIfCurrent(runtime, sessionId, now);
      clearPendingCompactionIfCurrent(session, pending);
      return result !== null;
    }

    // Idle-only `/compact` fallback when no usable compaction service path
    // ran above: pre-step callers never drive commands (busy mid-loop).
    const commands = options.isIdleCaller
      ? (deps.commandsForAgent?.(agent) ?? deps.commands ?? null)
      : null;
    if (commands === null) return false;
    runtime.pendingCauses.set(sessionId, {
      cause: pending.cause,
      estimate: pending.estimate,
      at: now,
    });
    const execution = await commands.execute(agent, "/compact", [], signal);
    if (isDshStale(deps)) return false;
    // Unknown command: admission misses log nothing, so drop the cause
    // entry but leave the stash — a later composition with /compact still
    // enforces.
    if (execution === undefined) {
      clearPendingCauseIfCurrent(runtime, sessionId, now);
      return false;
    }
    if (execution.result.kind !== "success") {
      // Command-reported failure (busy, cancelled): drop the cause entry,
      // arm the backoff like a dispatch throw so pre-steps don't hot-loop,
      // and drop the intent.
      clearPendingCauseIfCurrent(runtime, sessionId, now);
      if (session.lastEstimate !== null) {
        await persistCompactionFailure(
          deps.stateDirectory,
          runtime,
          deps,
          sessionId,
          now,
          session.lastEstimate,
        );
        // A reload inside the write window must not wipe a live
        // generation's freshly stashed intent.
        if (isDshStale(deps)) return false;
      }
      clearFiredIfCurrent(session, pending.cause, pending.estimate);
      clearPendingCompactionIfCurrent(session, pending);
      return false;
    }
    // `/compact` reports `{ kind: "success", text: "No compactable history yet." }`
    // with no compaction/end event when compactNow returned null — clean our
    // cause so it cannot mislabel a later cut, clear intent, and do not report
    // a compaction as landed. A committed cut already emitted `compaction/end`
    // (whose handler consumed the cause) and returns true.
    const noHistory = execution.result.text === "No compactable history yet.";
    clearPendingCauseIfCurrent(runtime, sessionId, now);
    clearPendingCompactionIfCurrent(session, pending);
    return !noHistory;
  } catch {
    if (isDshStale(deps)) return false;
    // A throw produces no compaction/end receipt, so no backoff would ever
    // arm: record the failure at the stashed estimate so the next trigger
    // re-evaluates under the cooldown instead of hot-looping. Non-abort
    // compactNow faults reach here too. Only still-unconsumed causes are cleared.
    // All `fired`/stash mutations run behind staleness guards and after the
    // backoff write, so a torn-down generation never touches live state.
    clearPendingCauseIfCurrent(runtime, sessionId, now);
    if (session.lastEstimate !== null) {
      await persistCompactionFailure(
        deps.stateDirectory,
        runtime,
        deps,
        sessionId,
        now,
        session.lastEstimate,
      );
      if (isDshStale(deps)) return false;
    }
    // Failed cuts write no compact receipt, so hydrated `triggerState` never
    // carries this stamp: roll it back (like Pi) so live and hydrated `fired`
    // agree, and rely on `lastCompactionFailure` (present both live and after
    // hydration) to gate retries during cooldown and the growth band.
    clearFiredIfCurrent(session, pending.cause, pending.estimate);
    clearPendingCompactionIfCurrent(session, pending);
    return false;
  } finally {
    session.compactionInFlight = false;
  }
}

function readAgent(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return null;
  return (payload as Record<string, unknown>).agent ?? null;
}

// Status payloads are flat `{ agent, status }` (host contract); a single
// envelope level is tolerated for forward compatibility. Unknown shapes
// yield a null agent, which the caller skips.
function readStatusUpdate(payload: unknown): { agent: unknown; status: unknown } {
  if (typeof payload !== "object" || payload === null) return { agent: null, status: null };
  const record = payload as Record<string, unknown>;
  const agent = record.agent;
  const unwrapped =
    typeof agent === "object" && agent !== null && "agent" in agent
      ? (agent as Record<string, unknown>).agent
      : agent;
  return { agent: unwrapped ?? null, status: record.status ?? null };
}

function readSignal(payload: unknown): AbortSignal | null {
  if (typeof payload !== "object" || payload === null) return null;
  const signal = (payload as Record<string, unknown>).signal;
  return signal instanceof AbortSignal ? signal : null;
}

function readSessionId(agent: unknown): string | null {
  if (typeof agent !== "object" || agent === null) return null;
  const session = (agent as Record<string, unknown>).session;
  if (typeof session !== "object" || session === null) return null;
  const id = (session as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}
