import {
  type CacheBaseline,
  type CacheBaselineMessage,
  cacheMessageFromParts,
  compareCacheBaselines,
  createCacheBaseline,
  hashCanonical,
} from "@jwitmann/vcc-brain-core/context/cache-step";
import type { CacheStepReceipt } from "@jwitmann/vcc-brain-core/context/receipts";
import { Data, Effect } from "effect";

import { inspectPath, PathKindError } from "../../filesystem.ts";
import { isRecord } from "../../utils.ts";
import { OPENCODE_DB_NAMES, parseUserText } from "../recall-cross/opencode.ts";
import { RECALL_INDEX_BUSY_TIMEOUT_MS, type SqliteDatabase } from "../recall-cross/store.ts";
import {
  isSafeNonNegativeInteger,
  MAX_EPOCH_MS,
  nonNegativeFiniteOrNull,
  pairModelKey,
} from "./dsh.ts";

// Offline OpenCode session harvester (read-only). Reads `session_message`
// (v2 schema) from `opencode.db` and `opencode-local.db` under a data root
// using read-only `node:sqlite` opens and index-backed queries only. Legacy
// `message`/`part` tables are frozen and their sessions were verified to be a
// subset of `session_message`, so harvesting only `session_message` avoids
// double-counting migrated sessions. Assistant message parts are mutually
// exclusive per message in v2 (either non-empty `data.content` or
// `session_part` rows keyed by `message_id`/`ordinal`, only on assistant
// rows) — verified on live data and never summed both. History
// reconstruction approximates OpenCode's context assembly (`source:
// "history"`): base system prompt is not persisted per step and tool
// schemas are not stored on message rows (`toolsSignature` is null so
// `toolsChanged` is null after the first step); each `system` row with
// non-empty text replaces the single leading system message (kept outside
// `history` so compaction preserves it); completed compaction rows with
// non-blank summary replace non-system history with summary plus non-blank
// recent when present; and `tool` blocks normalize into `tool-call` plus
// `tool-result` parts inside their assistant message. Receipts never contain message text or paths.

export const OPENCODE_SESSION_IDS_SQL =
  "SELECT DISTINCT session_id FROM session_message ORDER BY session_id";
export const OPENCODE_MESSAGES_SQL =
  "SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq";
export const OPENCODE_PARTS_SQL =
  "SELECT message_id, ordinal, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal";

export type OpenCodeHarvestSummary = {
  readonly receipts: readonly CacheStepReceipt[];
  readonly filesRead: number;
  readonly filesSkipped: readonly { readonly file: string; readonly reason: string }[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
  readonly duplicateSessionsSkipped: number;
};

type OpenCodeSessionHarvest = {
  readonly sessionId: string;
  readonly receipts: readonly CacheStepReceipt[];
  readonly stepsSkipped: number;
  readonly corruptLines: number;
};

type OpenCodeDbHarvest = {
  readonly sessions: readonly OpenCodeSessionHarvest[];
};

type OpenCodeDbHarvestResult =
  | { readonly ok: true; readonly harvest: OpenCodeDbHarvest }
  | { readonly ok: false; readonly reason: OpenCodeHarvestFailureReason };

type OpenCodeHarvestFailureReason = "unreadable" | "missing-table";

class OpenCodeHarvestError extends Data.TaggedError("OpenCodeHarvestError")<{
  readonly file: string;
  readonly reason: OpenCodeHarvestFailureReason;
}> {}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(values: readonly unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function toolResultText(state: Record<string, unknown> | null): string {
  if (state === null) return "";
  const pieces: string[] = [];
  if (Array.isArray(state.content)) {
    for (const block of state.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        pieces.push(block.text);
      }
    }
  }
  const errorText =
    isRecord(state.error) && typeof state.error.message === "string"
      ? state.error.message
      : typeof state.error === "string"
        ? state.error
        : "";
  if (errorText !== "" && !pieces.includes(errorText)) pieces.push(errorText);
  return pieces.join("\n\n");
}

// Normalizes OpenCode v2 content blocks (`data.content` items and
// `session_part` `data` share the same shape) into Core token-counter parts.
// `native` encrypted reasoning blobs and `metadata` are deliberately omitted
// from both signatures and local token text.
export function normalizeOpenCodeParts(rawItems: readonly unknown[]): readonly unknown[] {
  const parts: unknown[] = [];
  for (const item of rawItems) {
    if (!isRecord(item)) continue;
    if ((item.type === "text" || item.type === "reasoning") && typeof item.text === "string") {
      parts.push({ type: item.type, text: item.text });
    } else if (item.type === "tool") {
      const state = isRecord(item.state) ? item.state : null;
      const id = typeof item.id === "string" ? item.id : "";
      const name = typeof item.name === "string" ? item.name : "";
      parts.push({
        type: "tool-call",
        id,
        name,
        input: state !== null ? (state.input ?? null) : null,
      });
      parts.push({
        type: "tool-result",
        id,
        name,
        result: { type: "text", value: toolResultText(state) },
      });
    }
  }
  return parts;
}

export function groupSessionParts(partRows: readonly unknown[]): {
  readonly partsByMessageId: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  readonly corruptRows: number;
} {
  const groups = new Map<string, { ordinal: number; data: Record<string, unknown> }[]>();
  let corruptRows = 0;

  for (const rawRow of partRows) {
    if (!isRecord(rawRow)) {
      corruptRows += 1;
      continue;
    }
    const messageId = typeof rawRow.message_id === "string" ? rawRow.message_id : "";
    const data = typeof rawRow.data === "string" ? parseJsonRecord(rawRow.data) : null;
    if (messageId === "" || data === null) {
      corruptRows += 1;
      continue;
    }
    const ordinal =
      typeof rawRow.ordinal === "number" && Number.isFinite(rawRow.ordinal) ? rawRow.ordinal : 0;
    const group = groups.get(messageId) ?? [];
    group.push({ ordinal, data });
    groups.set(messageId, group);
  }

  const partsByMessageId = new Map<string, readonly Record<string, unknown>[]>();
  for (const [messageId, group] of groups) {
    group.sort((left, right) => left.ordinal - right.ordinal);
    partsByMessageId.set(
      messageId,
      group.map(entry => entry.data),
    );
  }
  return { partsByMessageId, corruptRows };
}

function extractSessionSteps(
  sessionId: string,
  messageRows: readonly unknown[],
  partRows: readonly unknown[],
): OpenCodeSessionHarvest {
  const { partsByMessageId, corruptRows } = groupSessionParts(partRows);
  let corruptLines = corruptRows;

  let systemMessages: CacheBaselineMessage[] = [];
  let history: CacheBaselineMessage[] = [];
  let previousBaseline: CacheBaseline | null = null;
  const receipts: CacheStepReceipt[] = [];
  let stepsSkipped = 0;

  for (const rawRow of messageRows) {
    if (!isRecord(rawRow)) {
      corruptLines += 1;
      continue;
    }
    const parsed = typeof rawRow.data === "string" ? parseJsonRecord(rawRow.data) : null;
    if (parsed === null) {
      corruptLines += 1;
      continue;
    }
    const type = typeof rawRow.type === "string" ? rawRow.type : "";

    if (type === "system") {
      if (typeof parsed.text === "string" && parsed.text !== "") {
        systemMessages = [cacheMessageFromParts("system", [{ type: "text", text: parsed.text }])];
      }
    } else if (type === "user") {
      const text = typeof rawRow.data === "string" ? parseUserText(rawRow.data) : null;
      const fileParts = Array.isArray(parsed.files)
        ? parsed.files.map(file => ({
            type: "text",
            text: `[attachment ${hashCanonical(file).slice(0, 16)}]`,
          }))
        : [];
      const parts = [...(text === null ? [] : [{ type: "text", text }]), ...fileParts];
      if (parts.length > 0) history.push(cacheMessageFromParts("user", parts));
    } else if (type === "synthetic") {
      if (typeof parsed.text === "string" && parsed.text !== "") {
        history.push(cacheMessageFromParts("user", [{ type: "text", text: parsed.text }]));
      }
    } else if (type === "compaction") {
      if (
        parsed.status === "completed"
        && typeof parsed.summary === "string"
        && parsed.summary.trim() !== ""
      ) {
        const summaryParts: { type: "text"; text: string }[] = [
          { type: "text", text: parsed.summary },
        ];
        if (typeof parsed.recent === "string" && parsed.recent.trim() !== "") {
          summaryParts.push({ type: "text", text: parsed.recent });
        }
        history = [cacheMessageFromParts("user", summaryParts)];
      }
    } else if (type === "assistant") {
      const embedded = Array.isArray(parsed.content) ? parsed.content : [];
      const messageId = typeof rawRow.id === "string" ? rawRow.id : "";
      const partGroup = messageId === "" ? undefined : partsByMessageId.get(messageId);
      const rawItems = embedded.length > 0 ? embedded : (partGroup ?? []);
      const parts = normalizeOpenCodeParts(rawItems);
      const assistantMessage = parts.length > 0 ? cacheMessageFromParts("assistant", parts) : null;

      const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
      const inputTokens = tokens === null ? null : nonNegativeFiniteOrNull(tokens.input);
      const timeRecord = isRecord(parsed.time) ? parsed.time : null;
      const endedAtMs = firstFiniteNumber([
        timeRecord === null ? undefined : timeRecord.completed,
        timeRecord === null ? undefined : timeRecord.created,
        rawRow.time_created,
      ]);

      if (
        inputTokens === null
        || endedAtMs === null
        || endedAtMs < -MAX_EPOCH_MS
        || endedAtMs > MAX_EPOCH_MS
      ) {
        stepsSkipped += 1;
      } else {
        const cache = tokens !== null && isRecord(tokens.cache) ? tokens.cache : null;
        const model = isRecord(parsed.model) ? parsed.model : null;
        const baseline = createCacheBaseline({
          endedAtMs,
          modelKey: model === null ? null : pairModelKey(model.providerID, model.id),
          // Tool schemas are not persisted per OpenCode message row.
          toolsSignature: null,
          messages: [...systemMessages, ...history],
        });
        const comparison = compareCacheBaselines(previousBaseline, baseline);
        const seq = isSafeNonNegativeInteger(rawRow.seq) ? rawRow.seq : null;
        receipts.push({
          kind: "cache-step",
          harness: "opencode",
          source: "history",
          sessionId,
          seq,
          at: new Date(endedAtMs).toISOString(),
          endedAtMs,
          modelKey: baseline.modelKey,
          input: inputTokens,
          cacheRead: cache === null ? null : nonNegativeFiniteOrNull(cache.read),
          cacheWrite: cache === null ? null : nonNegativeFiniteOrNull(cache.write),
          costUsd: nonNegativeFiniteOrNull(parsed.cost),
          sameModel: comparison.sameModel,
          systemChanged: comparison.systemChanged,
          toolsChanged: comparison.toolsChanged,
          prefixCommonTokensEst: comparison.prefixCommonTokensEst,
          prefixTotalTokensEst: comparison.prefixTotalTokensEst,
          msSincePrevStep: comparison.msSincePrevStep,
          cacheTtlMs: null,
        });
        previousBaseline = baseline;
      }

      if (assistantMessage !== null) history.push(assistantMessage);
    }
  }

  return { sessionId, receipts, stepsSkipped, corruptLines };
}

function harvestOpenCodeDb(
  databaseSyncClass: typeof import("node:sqlite").DatabaseSync,
  filePath: string,
): OpenCodeDbHarvestResult {
  let db: SqliteDatabase;
  try {
    db = new databaseSyncClass(filePath, { readOnly: true }) as unknown as SqliteDatabase;
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  try {
    try {
      db.exec(`PRAGMA busy_timeout=${RECALL_INDEX_BUSY_TIMEOUT_MS}`);
    } catch {
      // Best-effort on read-only handles; indexed reads below still attempt.
    }
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const names = new Set<string>();
    if (Array.isArray(tableRows)) {
      for (const row of tableRows) {
        if (isRecord(row) && typeof row.name === "string") names.add(row.name);
      }
    }
    if (!names.has("session_message")) return { ok: false, reason: "missing-table" };
    const hasParts = names.has("session_part");

    const messageStatement = db.prepare(OPENCODE_MESSAGES_SQL);
    const partStatement = hasParts ? db.prepare(OPENCODE_PARTS_SQL) : null;

    const rawIds = db.prepare(OPENCODE_SESSION_IDS_SQL).all();
    const sessionIds: string[] = [];
    for (const row of rawIds) {
      if (isRecord(row) && typeof row.session_id === "string" && row.session_id !== "") {
        sessionIds.push(row.session_id);
      }
    }

    const sessions: OpenCodeSessionHarvest[] = [];
    for (const sessionId of sessionIds) {
      const messageRows = messageStatement.all(sessionId);
      const partRows = partStatement === null ? [] : partStatement.all(sessionId);
      sessions.push(extractSessionSteps(sessionId, messageRows, partRows));
    }
    return { ok: true, harvest: { sessions } };
  } finally {
    try {
      db.close();
    } catch {
      // Close best-effort so close failures never mask the harvest result.
    }
  }
}

export const harvestOpenCodeSessions = Effect.fn("harvestOpenCodeSessions")(function* (
  root: string,
) {
  const rootKind = yield* inspectPath(root);
  if (rootKind === "missing") {
    return {
      receipts: [],
      filesRead: 0,
      filesSkipped: [],
      stepsSkipped: 0,
      corruptLines: 0,
      duplicateSessionsSkipped: 0,
    } satisfies OpenCodeHarvestSummary;
  }
  if (rootKind !== "directory") {
    return yield* new PathKindError({ path: root, expected: "directory", actual: rootKind });
  }

  const sqliteResult = yield* Effect.result(
    Effect.tryPromise({
      try: () => import("node:sqlite"),
      catch: () => null,
    }),
  );
  if (sqliteResult._tag === "Failure") {
    return {
      receipts: [],
      filesRead: 0,
      filesSkipped: [{ file: `${root}/opencode.db`, reason: "sqlite-unavailable" }],
      stepsSkipped: 0,
      corruptLines: 0,
      duplicateSessionsSkipped: 0,
    } satisfies OpenCodeHarvestSummary;
  }
  const sqlite = sqliteResult.success;

  const seenSessionIds = new Set<string>();
  const receipts: CacheStepReceipt[] = [];
  const filesSkipped: { file: string; reason: string }[] = [];
  let filesRead = 0;
  let stepsSkipped = 0;
  let corruptLines = 0;
  let duplicateSessionsSkipped = 0;

  for (const name of OPENCODE_DB_NAMES) {
    const dbPath = `${root}/${name}`;
    if ((yield* inspectPath(dbPath)) !== "file") continue;
    const result = yield* Effect.result(
      Effect.try({
        try: () => harvestOpenCodeDb(sqlite.DatabaseSync, dbPath),
        catch: () => new OpenCodeHarvestError({ file: dbPath, reason: "unreadable" }),
      }),
    );
    if (result._tag === "Failure") {
      filesSkipped.push({ file: result.failure.file, reason: result.failure.reason });
      continue;
    }
    if (!result.success.ok) {
      filesSkipped.push({ file: dbPath, reason: result.success.reason });
      continue;
    }
    filesRead += 1;
    for (const session of result.success.harvest.sessions) {
      if (seenSessionIds.has(session.sessionId)) {
        duplicateSessionsSkipped += 1;
        continue;
      }
      seenSessionIds.add(session.sessionId);
      receipts.push(...session.receipts);
      stepsSkipped += session.stepsSkipped;
      corruptLines += session.corruptLines;
    }
  }

  return {
    receipts,
    filesRead,
    filesSkipped,
    stepsSkipped,
    corruptLines,
    duplicateSessionsSkipped,
  } satisfies OpenCodeHarvestSummary;
});
