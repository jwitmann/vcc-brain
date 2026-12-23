import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  missingOmissionMessage,
  prunedOmissionMessage,
} from "@jwitmann/vcc-brain-core/context/notices";
import { appendReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import {
  hasOmissionMapping,
  OMISSION_FULL_SWEEP_INTERVAL_MS,
  pruneOmissions,
  type RetentionPolicy,
  readOmission,
  shouldRunOmissionSweep,
  storeOmissions,
} from "@jwitmann/vcc-brain-core/context/store";
import { countTextTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import { exceedsThresholds } from "@jwitmann/vcc-brain-core/context/triggers";
import { projectConfigPaths } from "@jwitmann/vcc-brain-core/memory/roots";
import { scrubToolContent } from "@jwitmann/vcc-brain-core/redact";
import {
  DEFAULT_REDACT_POLICY,
  parseRedactBlock,
  type RedactPolicy,
} from "@jwitmann/vcc-brain-core/redact/policy";
import { Type } from "typebox";

import {
  buildPiRecallSpace,
  hasUnmappedVccCheckpoint,
  type PiCheckpointStore,
  type PiRecallSessionManager,
  readPiCheckpointStore,
  recallCheckpointText,
} from "./checkpoint-map.ts";
import {
  type PiContextManagementConfig,
  parsePiContextManagementBlock,
  toPiRetentionPolicy,
} from "./context-config.ts";
import { buildPiTrimNotices, type PiTrimMessage, planPiTrim } from "./context-trim.ts";
import {
  formatPiRecallReply,
  formatPiSearchReply,
  InvalidSearchPatternError,
  type PiPlacedMessage,
  recallFromPlacedPiSnapshot,
  resolvePiPlacedSelections,
  searchPlacedPiSnapshot,
} from "./recall-snapshot.ts";
import {
  ensurePiBrainRefusal,
  ensurePiSessionHydrated,
  isPiBrainAvailable,
  type PiSessionRuntime,
  piSessionDir,
  piSessionID,
  runPiSessionSerialized,
} from "./session-runtime.ts";

// Pi context-management wiring: trim-on-context plus the read_omitted
// recovery tool. Mirrors packages/opencode-v2/src/context.ts, adapted to
// Pi seams:
//
// - Config lives in `<project>/.vcc-brain/config.json` for the session's
//   project directory (`context.cwd`, legacy `<project>/.operator/config.json`
//   fallback): flat `contextManagement` etc. blocks with no wrapper key and
//   no settings.json layer. Absent file or absent block means defaults; a
//   present block with wrong-typed values fails loud (notify + skip trim).
// - The omission store root is `<sessionDir>/vcc-brain/omitted` with the
//   session ID from `sessionManager.getSessionId()` — Pi hands extensions
//   a per-session directory, so no global state directory is needed.
// - Trim runs on the context-event messages before the preamble is
//   prepended; the handler returns the replacement messages. Host-persisted
//   requests stay byte-intact: only toolResult *outputs* are replaced,
//   never inputs (2026-11-30 rule).
// - Receipts land next to the store (`<sessionDir>/vcc-brain/receipts`)
//   for the same audit trail opencode-v2 keeps.

const PI_AGENT_DIR_NAME = join(".pi", "agent");

// Effective Pi agent directory (H8). `--agent-dir` / PI_CODING_AGENT_DIR
// moves pi-tuck state/markers away from `~/.pi/agent`;
// the host sets the variable before extensions load, so the environment
// is the source of truth here (mirroring host `getAgentDir`, which reads
// the same variable). Read per call, never cached: the host explicitly
// warns that a load-time cache silently keeps the default profile.
export function piAgentDir(home: string): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  if (typeof override === "string" && override !== "") {
    return override.startsWith("~/") ? join(home, override.slice(2)) : override;
  }
  return join(home, PI_AGENT_DIR_NAME);
}

// Per-event memoized project-config root loader (P3). One `context` event
// fans out to trim (`contextManagement`) and refresh/reminders (`brainUpdates`
// / `preambleRefresh` / `agents` / `redact`); without sharing, each parses
// the same file again. The factory is created fresh per event in index.ts —
// never module-level — so editing `.vcc-brain/config.json` mid-session takes
// effect on the next event without restarting Pi. Rejections cache like
// successes: trim and refresh see the same failure within one event.
export function memoPiProjectConfigBlock(
  projectDirectory: string,
  read: ((projectDirectory: string) => Promise<unknown>) | undefined,
): () => Promise<unknown> {
  let cached: Promise<unknown> | null = null;
  return () => (cached ??= (read ?? readPiProjectConfigBlock)(projectDirectory));
}

// Single reader for `<project>/.vcc-brain/config.json` (legacy
// `<project>/.operator/config.json` fallback in Core `projectConfigPaths`
// order), returning the parsed flat root object (never unwrapping a
// `vcc-brain` key and never reading Pi `settings.json`). Context-management,
// brain-config, and redact loaders share it so one `context` event parses
// the file once. Only an absent file (ENOENT on both candidates) returns
// undefined (defaults): EACCES/EIO/EISDIR and other read failures throw
// fail-loud rather than silently disabling features (R5), unparseable JSON
// throws, and a non-object JSON root throws.
export async function readPiProjectConfigBlock(projectDirectory: string): Promise<unknown> {
  if (typeof projectDirectory !== "string" || projectDirectory === "") return undefined;
  for (const candidate of projectConfigPaths(projectDirectory)) {
    let raw: string;
    try {
      raw = await readFile(candidate, "utf8");
    } catch (cause) {
      if (
        typeof cause === "object"
        && cause !== null
        && "code" in cause
        && (cause as { readonly code?: unknown }).code === "ENOENT"
      ) {
        continue;
      }
      throw new Error(
        `VCC Brain: cannot read project config file (${candidate}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (cause) {
      throw new Error(
        `VCC Brain: project config file is not valid JSON (${candidate}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`VCC Brain: project config file must contain a JSON object (${candidate}).`);
    }
    return parsed;
  }
  return undefined;
}

export async function loadPiContextConfig(
  projectDirectory: string,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<PiContextManagementConfig> {
  const block = await (loadBlock ?? (() => readPiProjectConfigBlock(projectDirectory)))();
  const management =
    typeof block === "object" && block !== null && "contextManagement" in block
      ? (block as { readonly contextManagement?: unknown }).contextManagement
      : undefined;
  const result = parsePiContextManagementBlock(management);
  if (!result.ok) {
    throw new Error(`VCC Brain: ${result.error.message}`);
  }
  return result.value;
}

// Redaction policy for model-bound tool outputs from the project's
// `.vcc-brain/config.json` `redact` block. Same fail-loud parse as the
// block above (a wrong-typed redact block throws); tool call sites catch
// and fall back to the default-on policy, which is the safe direction — a
// broken block over-scrubs, never under-scrubs. The policy loads per tool
// call without an explicit loader, matching the per-event reads on the
// trigger and compaction paths.
export async function loadPiRedactPolicy(
  projectDirectory: string,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<RedactPolicy> {
  const block = await (loadBlock ?? (() => readPiProjectConfigBlock(projectDirectory)))();
  const redact =
    typeof block === "object" && block !== null && "redact" in block
      ? (block as { readonly redact?: unknown }).redact
      : undefined;
  const result = parseRedactBlock(redact, undefined, "redact");
  if (!result.ok) {
    throw new Error(`VCC Brain: ${result.error.message}`);
  }
  return result.value;
}

export function piStateRoots(sessionDir: string): {
  readonly base: string;
  readonly omittedRoot: string;
  readonly receiptRoot: string;
} {
  const base = join(sessionDir, "vcc-brain");
  return {
    base,
    omittedRoot: join(base, "omitted"),
    receiptRoot: join(base, "receipts"),
  };
}

export type PiToolSessionManager = PiRecallSessionManager & {
  getSessionId(): string;
  getSessionDir(): string;
};

export type PiToolRecallSpace = {
  readonly sessionID: string;
  readonly sessionDir: string;
  readonly branch: readonly unknown[];
  readonly store: PiCheckpointStore | null;
  readonly space: readonly PiPlacedMessage[];
};

// Resolution space for the same-session recall/search tools: legacy mapping
// seqs when covered, otherwise current-branch walk order. Null when there
// is no live session to read from; an empty space means the session has no
// recallable history yet. The branch and store ride along so checkpoint
// ordinals resolve straight off the session record and the unmapped-cut
// guard can inspect both.
async function recallSpaceForTool(ctx: {
  readonly sessionManager: PiToolSessionManager;
}): Promise<PiToolRecallSpace | null> {
  let sessionID: string;
  let sessionDir: string;
  try {
    sessionID = ctx.sessionManager.getSessionId();
    sessionDir = ctx.sessionManager.getSessionDir();
  } catch {
    return null;
  }
  let branch: unknown[];
  try {
    branch = ctx.sessionManager.getBranch();
  } catch {
    return null;
  }
  if (!Array.isArray(branch)) {
    return null;
  }
  const store = await readPiCheckpointStore(sessionDir, sessionID);
  const space = buildPiRecallSpace(
    {
      getBranch: () => branch,
      getEntry: (id: string) => ctx.sessionManager.getEntry(id),
    },
    store,
  );
  return { sessionID, sessionDir, branch, store, space };
}

export type PiRetentionRunInput = {
  readonly policy: RetentionPolicy;
  readonly lastSweepAt: number | null;
  readonly now: number;
};

// Plans and stores one trim pass WITHOUT mutating the messages: the caller
// applies the returned replacements only after the audit receipt lands, so a
// failed receipt write leaves the request untouched instead of omitting
// payloads with no audit trail. Messages the store rejects keep their
// original content. `omissionCount` and `removedTokens` are totals across
// every replaced part on this pass (fresh and pre-existing); callers audit
// passes with `freshOmissionCount > 0` plus any session with unreceipted debt.
export async function planAndStorePiTrim(
  messages: readonly ToolResultMessage[],
  keepRecentTurns: number,
  omittedRoot: string,
  sessionID: string,
  retention: PiRetentionRunInput,
): Promise<{
  readonly omissionCount: number;
  readonly removedTokens: number;
  readonly freshOmissionCount: number;
  readonly replacements: readonly { readonly messageIndex: number; readonly notice: string }[];
  readonly lastOmissionFullSweepAt: number | null;
}> {
  const { requests } = planPiTrim(messages as readonly PiTrimMessage[], keepRecentTurns);
  if (requests.length === 0) {
    return {
      omissionCount: 0,
      removedTokens: 0,
      freshOmissionCount: 0,
      replacements: [],
      lastOmissionFullSweepAt: retention.lastSweepAt,
    };
  }
  const stored = await storeOmissions(omittedRoot, sessionID, requests);
  const ids = stored.ok ? stored.value.ids : new Map<string, string>();
  const { replacements } = buildPiTrimNotices(requests, ids);
  const tokensByIndex = new Map<number, number>();
  for (const request of requests) {
    tokensByIndex.set(request.messageIndex, request.tokens);
  }
  let removedTokens = 0;
  for (const replacement of replacements) {
    removedTokens += Math.max(
      0,
      (tokensByIndex.get(replacement.messageIndex) ?? 0) - countTextTokens(replacement.notice),
    );
  }

  // Index rows are append-only tombstones, so ids.size counts all-time keys
  // and is never a retention trigger. Count-only sweeps run on stores adding
  // files; full policy sweeps run at most every OMISSION_FULL_SWEEP_INTERVAL_MS.
  // Pi's omission root is per-session (<sessionDir>/vcc-brain/omitted), so no
  // cross-session sweep applies here (unlike OpenCode's shared global root).
  const freshIds = new Set<string>();
  let lastFullSweepAt = retention.lastSweepAt;
  if (stored.ok) {
    for (const key of stored.value.stored) {
      const id = stored.value.ids.get(key);
      if (id !== undefined) {
        freshIds.add(id);
      }
    }
    if (retention.policy.maxPayloads !== null && freshIds.size > 0) {
      await pruneOmissions(
        omittedRoot,
        sessionID,
        { maxAgeMs: null, maxPayloads: retention.policy.maxPayloads, maxBytes: null },
        retention.now,
        freshIds,
      );
    }
    if (
      shouldRunOmissionSweep(retention.lastSweepAt, retention.now, OMISSION_FULL_SWEEP_INTERVAL_MS)
    ) {
      lastFullSweepAt = retention.now;
      await pruneOmissions(omittedRoot, sessionID, retention.policy, retention.now, freshIds);
    }
  }

  return {
    omissionCount: replacements.length,
    removedTokens,
    freshOmissionCount: freshIds.size,
    replacements,
    lastOmissionFullSweepAt: lastFullSweepAt,
  };
}

// Exact package-source specs for `pi-tuck` from settings `packages` entries
// (e.g. `"npm:pi-tuck"`, `"npm:pi-tuck@1.19.12"`, or `"pi-tuck"`). Local
// directory sources (`source: "local"`, `origin: "top-level"`) never count by
// folder path: local folder names are not plugin identities.
function isPiTuckPackageSource(source: string): boolean {
  if (source === "pi-tuck" || source === "npm:pi-tuck") {
    return true;
  }
  return source.startsWith("pi-tuck@") || source.startsWith("npm:pi-tuck@");
}

function sourceInfoNamesPiTuck(sourceInfo: unknown): boolean {
  if (typeof sourceInfo !== "object" || sourceInfo === null) {
    return false;
  }
  const info = sourceInfo as { readonly origin?: unknown; readonly source?: unknown };
  if (info.origin !== "package" || typeof info.source !== "string") {
    return false;
  }
  return isPiTuckPackageSource(info.source);
}

// Runtime-artifact `pi-tuck` detection. Prefers `pi.getAllTools()` (`tuck_recall`
// or declared `npm:pi-tuck` package source) and `pi.getCommands()` (`tuck`,
// `tuck-incident`), with `pi-tuck.json` as a supplementary marker only — never
// matching local checkout folder paths.
export function isPiTuckPresent(pi: ExtensionAPI, homeDir: string | undefined): boolean {
  try {
    const tools = pi.getAllTools();
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        if (tool.name === "tuck_recall") {
          return true;
        }
        if (sourceInfoNamesPiTuck(tool.sourceInfo)) {
          return true;
        }
      }
    }
  } catch {
    // Stale extension context: fall through to commands / marker file.
  }
  try {
    const commands = pi.getCommands();
    if (Array.isArray(commands)) {
      for (const command of commands) {
        if (command.name === "tuck" || command.name === "tuck-incident") {
          return true;
        }
        if (sourceInfoNamesPiTuck(command.sourceInfo)) {
          return true;
        }
      }
    }
  } catch {
    // Stale extension context: fall through to marker file.
  }
  try {
    const agentDir = piAgentDir(homeDir ?? homedir());
    return existsSync(join(agentDir, "pi-tuck.json"));
  } catch {
    return false;
  }
}

// Memoized per runtime (`runtime.piTuckPresent`). Safe to call inside event
// handlers only (never at extension factory top level before Pi binds tools
// and commands). Callers inside stale contexts still get try/catch safety
// from `isPiTuckPresent`.
export function resolvePiTuckPresent(
  runtime: PiSessionRuntime,
  pi: ExtensionAPI,
  homeDir: string | undefined,
): boolean {
  if (runtime.piTuckPresent !== null) {
    return runtime.piTuckPresent;
  }
  const found = isPiTuckPresent(pi, homeDir);
  runtime.piTuckPresent = found;
  return found;
}

// Under `pi-tuck` remove only Brain's session recall/search tools from the
// active loadout (definitions stay registered in Pi's tool registry so
// `getAllTools()` still lists them, and TRIM's `vcc-brain-read_omitted`,
// `pi-tuck`'s `tuck_recall`, and cross-session tools are untouched). Never
// adds tools and never touches the active list in backstop, so user-disabled
// tools are never re-enabled. Commutes with pi-tuck's `historyToolNames`,
// which only adds/removes `tuck_recall`.
export function syncPiSessionRecallToolActivity(pi: ExtensionAPI, piTuckPresent: boolean): void {
  if (!piTuckPresent) {
    return;
  }
  try {
    const current = pi.getActiveTools();
    const next = current.filter(name => name !== "vcc-brain-recall" && name !== "vcc-brain-search");
    if (next.length !== current.length) {
      pi.setActiveTools(next);
    }
  } catch {
    // Stale context or host teardown: tool loadout sync is best-effort.
  }
}

export function registerPiContextManagement(pi: ExtensionAPI, runtime: PiSessionRuntime): void {
  // Definitions for read_omitted, recall, and search always register in Pi's
  // tool registry so getAllTools() lists them. Active loadout drops recall and
  // search under `pi-tuck` via syncPiSessionRecallToolActivity (re-applied on
  // session_start and each context pass).
  pi.on("session_start", () => {
    try {
      syncPiSessionRecallToolActivity(pi, resolvePiTuckPresent(runtime, pi, undefined));
    } catch {
      // Loadout holster is best-effort and never blocks session start.
    }
  });
  pi.registerTool({
    name: "vcc-brain-read_omitted",
    label: "VCC Brain Read Omitted",
    description:
      "Restore a trimmed tool-result payload from this session's omission store by content ID. "
      + "The omission notices left in context name the content ID to pass here. "
      + "Secret values are masked in the returned payload.",
    parameters: Type.Object({ contentID: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const contentID = (params as { readonly contentID?: unknown }).contentID;
      if (typeof contentID !== "string" || contentID.length === 0) {
        return {
          content: [{ type: "text", text: "contentID must be a non-empty string." }],
          details: null,
        };
      }
      let sessionID: string;
      let sessionDir: string;
      try {
        sessionID = ctx.sessionManager.getSessionId();
        sessionDir = ctx.sessionManager.getSessionDir();
      } catch {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      const { omittedRoot } = piStateRoots(sessionDir);
      const result = await readOmission(omittedRoot, sessionID, contentID);
      if (!result.ok) {
        const reason =
          result.error.cause instanceof Error ? result.error.cause.message : "unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Could not read omitted payload ${contentID}: ${reason}`,
            },
          ],
          details: null,
        };
      }
      // Scrubbed like every other tool output: omission payloads
      // enter turns, and turns leave the machine. A broken redact block
      // falls back to the default-on policy (over-scrub, never
      // under-scrub).
      const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
        () => DEFAULT_REDACT_POLICY,
      );
      if (result.value === null) {
        const mapping = await hasOmissionMapping(omittedRoot, sessionID, contentID);
        const text =
          mapping.ok && mapping.value
            ? prunedOmissionMessage(contentID)
            : missingOmissionMessage(contentID);
        return {
          content: [{ type: "text", text: scrubToolContent(text, redactPolicy) }],
          details: null,
        };
      }
      return {
        content: [{ type: "text", text: scrubToolContent(result.value, redactPolicy) }],
        details: null,
      };
    },
  });

  pi.registerTool({
    name: "vcc-brain-recall",
    label: "VCC Brain Recall",
    description:
      "Restore this session's history content. "
      + 'Takes a reference type and id: type "seq" with a seq selection like "3-7"; '
      + 'type "result" with a tool-result seq like "3"; type "checkpoint" with an '
      + 'ordinal like "1" (1 = oldest). Restores are structure-faithful but secret values are masked. '
      + "Seq positions come from vcc-brain-search over current branch history (branch navigation shifts them); checkpoint ordinals count compaction summaries on this branch. "
      + "Use vcc-brain-recall-session (not this tool) for other sessions.",
    parameters: Type.Object({ type: Type.String(), id: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const input = params as { readonly type?: unknown; readonly id?: unknown };
      if (input.type !== "seq" && input.type !== "result" && input.type !== "checkpoint") {
        return {
          content: [
            {
              type: "text",
              text: "Missing or invalid input: type must be one of seq, result, checkpoint.",
            },
          ],
          details: null,
        };
      }
      if (typeof input.id !== "string" || input.id.trim() === "") {
        return { content: [{ type: "text", text: "Missing required input: id." }], details: null };
      }
      const resolvedSpace = await recallSpaceForTool(
        ctx as Parameters<typeof recallSpaceForTool>[0],
      );
      if (resolvedSpace === null) {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      if (input.type === "checkpoint") {
        // Scrubbed at the boundary: checkpoint texts enter turns.
        const reply = recallCheckpointText(resolvedSpace.branch, input.id);
        const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
          () => DEFAULT_REDACT_POLICY,
        );
        return {
          content: reply.content.map(part => ({
            type: "text" as const,
            text: scrubToolContent(part.text, redactPolicy),
          })),
          details: null,
        };
      }
      if (hasUnmappedVccCheckpoint(resolvedSpace.branch, resolvedSpace.store)) {
        return {
          content: [
            {
              type: "text",
              text: "Cannot resolve seq pointers for this session: a checkpoint was persisted without its seq mapping (missing checkpoint-maps entry), and new compactions do not write seq mappings. Use type checkpoint with a branch checkpoint ordinal for checkpoint summaries, vcc-brain-read_omitted for omitted-NNN handles, or cross-session vcc-brain-search-sessions and vcc-brain-recall-session for pre-cut text.",
            },
          ],
          details: null,
        };
      }
      const space = resolvedSpace.space;
      if (space.length === 0) {
        return {
          content: [{ type: "text", text: "No recallable history yet for this session." }],
          details: null,
        };
      }
      const resolved = resolvePiPlacedSelections(space, input.type, input.id);
      if (resolved.errors.length > 0 || resolved.selections.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: resolved.errors.length > 0 ? resolved.errors.join("; ") : "Nothing to recall.",
            },
          ],
          details: null,
        };
      }
      const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
        () => DEFAULT_REDACT_POLICY,
      );
      // Scrubbed inside recall too (pre-truncation), and again at the
      // formatted reply boundary: restores enter turns.
      const recalled = recallFromPlacedPiSnapshot(space, resolved.selections, null, redactPolicy);
      return {
        content: [
          {
            type: "text",
            text: scrubToolContent(
              formatPiRecallReply(input.type, input.id, recalled),
              redactPolicy,
            ),
          },
        ],
        details: null,
      };
    },
  });

  pi.registerTool({
    name: "vcc-brain-search",
    label: "VCC Brain Search",
    description:
      "Search this session's history by keyword or regex. "
      + "Returns matching events with (seq N) pointers; use vcc-brain-recall to "
      + "restore any hit's content. Searches current branch history positions. Secret values are masked in hits and restores.",
    parameters: Type.Object({ pattern: Type.String() }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const input = params as { readonly pattern?: unknown };
      if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
        return {
          content: [{ type: "text", text: "Missing required input: pattern." }],
          details: null,
        };
      }
      const resolvedSpace = await recallSpaceForTool(
        ctx as Parameters<typeof recallSpaceForTool>[0],
      );
      if (resolvedSpace === null) {
        return {
          content: [{ type: "text", text: "Could not determine the current Pi session." }],
          details: null,
        };
      }
      if (hasUnmappedVccCheckpoint(resolvedSpace.branch, resolvedSpace.store)) {
        return {
          content: [
            {
              type: "text",
              text: "Cannot search this session: a checkpoint was persisted without its seq mapping (missing checkpoint-maps entry), and new compactions do not write seq mappings. Use cross-session vcc-brain-search-sessions to find pre-cut text in session logs, or vcc-brain-recall with type checkpoint for branch checkpoint summaries.",
            },
          ],
          details: null,
        };
      }
      const space = resolvedSpace.space;
      if (space.length === 0) {
        return {
          content: [{ type: "text", text: "No searchable history yet for this session." }],
          details: null,
        };
      }
      try {
        const redactPolicy = await loadPiRedactPolicy(ctx.cwd, undefined).catch(
          () => DEFAULT_REDACT_POLICY,
        );
        // Scrubbed inside search too (pre-truncation), and again at the
        // formatted reply boundary: hits enter turns.
        const found = searchPlacedPiSnapshot(space, input.pattern, null, redactPolicy);
        return {
          content: [
            {
              type: "text",
              text: scrubToolContent(formatPiSearchReply(input.pattern, found), redactPolicy),
            },
          ],
          details: null,
        };
      } catch (error) {
        if (error instanceof InvalidSearchPatternError) {
          return {
            content: [{ type: "text", text: `Invalid search pattern: ${error.source}.` }],
            details: null,
          };
        }
        throw error;
      }
    },
  });
}

// Runs one trim pass over the outgoing context messages when context
// management is enabled in the project `.vcc-brain/config.json`. Called from the single
// "context" handler in index.ts so preamble prepending and trim share one
// return path (Pi chains same-event handlers; two "context" handlers would
// risk one replacement clobbering the other).
export async function maybeTrimPiContext(
  messages: ToolResultMessage[],
  context: ExtensionContext,
  runtime: PiSessionRuntime,
  loadBlock: (() => Promise<unknown>) | undefined,
): Promise<void> {
  let config: PiContextManagementConfig;
  try {
    // A provided loader shares the event's single project-config read
    // (P3); without one the loader reads `<project>/.vcc-brain/config.json`
    // for `context.cwd` itself.
    config = await loadPiContextConfig(context.cwd, loadBlock);
  } catch (cause) {
    notifyConfigError(context, cause);
    return;
  }
  if (!config.enabled) {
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
  const { omittedRoot, receiptRoot } = piStateRoots(sessionDir);
  await ensurePiSessionHydrated(runtime, receiptRoot, piStateRoots(sessionDir).base, sessionID);
  if (!isPiBrainAvailable(runtime, sessionID)) {
    await ensurePiBrainRefusal(runtime, receiptRoot, sessionID);
    return;
  }
  // Trim applies only under threshold pressure: below both triggers an
  // unconditional pass would churn the prompt cache and discard old
  // outputs that still fit. Unknown usage skips too — without a size
  // there is no pressure to relieve, and the host's own overflow cut plus
  // the trigger path remain the safety net.
  const usage = context.getContextUsage();
  const estimatedTokens = usage?.tokens ?? null;
  const windowTokens = usage?.contextWindow ?? 0;
  if (
    estimatedTokens === null
    || !exceedsThresholds(estimatedTokens, windowTokens, {
      ratio: config.ratio,
      hardCapTokens: config.hardCapTokens,
    })
  ) {
    return;
  }
  // Trim writes serialize per session: concurrent `context` events share
  // one content-ID allocator, so unserialized writers can allocate the
  // same content ID twice. Recall/search resolve branch spaces directly and never touch trim stores.
  await runPiSessionSerialized(runtime, sessionID, async () => {
    const result = await planAndStorePiTrim(
      messages,
      config.keepRecentTurns,
      omittedRoot,
      sessionID,
      {
        policy: toPiRetentionPolicy(config),
        lastSweepAt: runtime.lastOmissionFullSweepAt.get(sessionID) ?? null,
        now: Date.now(),
      },
    );
    if (result.lastOmissionFullSweepAt !== null) {
      runtime.lastOmissionFullSweepAt.set(sessionID, result.lastOmissionFullSweepAt);
    }
    const { removedTokens, omissionCount, freshOmissionCount, replacements } = result;
    if (replacements.length === 0) {
      return;
    }
    // Audit passes that persisted new omissions plus any pass still carrying
    // unreceipted debt from an earlier failed receipt write: clean pure re-trim
    // passes re-emit identical notices and their trigger was already recorded.
    // Inside each receipt, `removed` and `omissions` still report total
    // reduction and replaced parts on that pass (`tokens` is pre-trim estimate).
    if (freshOmissionCount > 0 || runtime.unreceiptedTrim.has(sessionID)) {
      // The audit lands before any message is touched: a failed receipt
      // write leaves the request byte-intact instead of omitting payloads
      // with no trail for hydration to replay. Debt persists across turns
      // because re-trim of stored IDs reports freshOmissionCount === 0.
      runtime.unreceiptedTrim.add(sessionID);
      const receipted = await appendReceipt(receiptRoot, sessionID, {
        kind: "trim",
        trigger: estimatedTokens > config.hardCapTokens ? "hard-cap" : "ratio",
        at: new Date().toISOString(),
        tokens: estimatedTokens,
        removed: removedTokens,
        omissions: omissionCount,
      });
      if (!receipted.ok) {
        return;
      }
      runtime.unreceiptedTrim.delete(sessionID);
    }
    // Replacements cover fresh and already-stored ids alike, so every
    // context event re-trims deterministically (Pi never persists the
    // trimmed view). Skipped only when the audit above failed.
    const byIndex = new Map(
      replacements.map(replacement => [replacement.messageIndex, replacement]),
    );
    for (const [index, replacement] of byIndex) {
      const message = messages[index];
      if (message === undefined) continue;
      message.content = [{ type: "text", text: replacement.notice }];
    }
  });
}

function notifyConfigError(context: ExtensionContext, cause: unknown): void {
  if (!context.hasUI) return;
  const detail = cause instanceof Error ? cause.message : String(cause);
  context.ui.setStatus("__operator", context.ui.theme.fg("error", "· VCC Brain Config Error"));
  context.ui.notify(`${detail} Context management is off for this request.`, "error");
}
