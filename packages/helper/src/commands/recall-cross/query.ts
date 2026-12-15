// Cross-session recall query + single-session recall (Step 4). Rendering,
// search, and full-text session pulls live here; `cli.ts` only parses args
// and calls in. Runs only in the helper CLI process (node). On-demand sync, then FTS5 `MATCH` + BM25 candidate
// collection, then `instr` fallback when `MATCH` misses or the query
// carries punctuation/single characters. The helper collects candidates in
// BM25 order; core `rankRecall` applies the single final ordering.

import {
  cutExcerpt,
  DEFAULT_RECALL_CROSS_TOP_N,
  RECALL_CROSS_EXCERPT_HEADER,
  rankRecall,
} from "@jwitmann/vcc-brain-core/recall-cross/ranking";
import { scrubToolContent } from "@jwitmann/vcc-brain-core/redact";
import type { RedactPolicy } from "@jwitmann/vcc-brain-core/redact/policy";
import type {
  RecallHarness,
  RecallHit,
  SessionRecord,
} from "@jwitmann/vcc-brain-core/recall-cross/types";
import { Effect, FileSystem } from "effect";

import type { CliContext } from "../../utils.ts";
import { isRecord } from "../../utils.ts";
import { normalizeProject } from "./dsh.ts";
import {
  coerceNumber,
  ensureRecallIndexPaths,
  isSqliteBusyError,
  openDatabase,
  type RecallIndexPaths,
  recallIndexPaths,
  rowToRecord,
  type SqliteDatabase,
  syncDshIndex,
} from "./index.ts";
import { defaultOpencodeDbPaths, isOpencodeCold, syncOpencodeIndex } from "./opencode.ts";
import { resolveMutualPeers } from "./peers.ts";
import { defaultPiSessionsRoot, syncPiIndex } from "./pi.ts";
import { readProjectRedactPolicy } from "../../redact-policy.ts";

export type RecallQueryOptions = {
  readonly keywords: readonly string[];
  readonly project: string;
  readonly peers: readonly string[];
  readonly harness?: RecallHarness | "all";
  readonly topN?: number;
  readonly now: number;
  readonly opencodeDbPaths?: readonly string[];
  // Resolved redaction policy for the model-bound excerpts. Null means the
  // default policy (the no-config contract); the CLI entry point resolves
  // the project file, tests pass explicit policies.
  readonly redactPolicy: Partial<RedactPolicy> | null;
};

// Which harness syncs a query path runs. Harness selection controls
// synchronization as well as result filtering (P1.4): a Pi-only operation
// never invokes the DSH or OpenCode syncs, so an unrelated broken store
// cannot fail it. Exported for tests.
export type HarnessSyncScope = {
  readonly dsh: boolean;
  readonly pi: boolean;
  readonly opencode: boolean;
};

// Cold backfill (first run over hundreds of thousands of foreign rows)
// runs only in the explicit `recall-cross index` step, never on the query
// path: a missing/never-indexed store is a clean error directing the user
// to index first, never a silent latency ambush. The `*Wants` predicates
// scope the work — an explicit `--harness dsh` skips OpenCode entirely.
function opencodeWants(harness: RecallHarness | "all" | undefined): boolean {
  return harness === undefined || harness === "all" || harness === "opencode";
}

function dshWants(harness: RecallHarness | "all" | undefined): boolean {
  return harness === undefined || harness === "all" || harness === "dsh";
}

export function querySyncScope(harness: RecallHarness | "all" | undefined): HarnessSyncScope {
  return {
    dsh: dshWants(harness),
    pi: piWants(harness),
    opencode: opencodeWants(harness),
  };
}

// Cold-start probe for the CLI wrappers (R7): the sqlite file must be
// checked BEFORE `ensureRecallIndexPaths` (which creates it), otherwise
// the inner "run recall-cross index first" branches are unreachable.
export const recallIndexPresent = Effect.fn("recallIndexPresent")(function* (
  paths: RecallIndexPaths,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(paths.sqlite).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );
});

// The recall path takes a session id instead of a harness flag; the id
// prefix selects the owning sync. Bare (unprefixed) ids keep the legacy
// sync-everything behavior so old pointers still resolve.
export function recallSyncScope(sessionId: string): HarnessSyncScope {
  if (sessionId.startsWith("pi:")) {
    return { dsh: false, pi: true, opencode: false };
  }
  if (sessionId.startsWith("dsh:")) {
    return { dsh: true, pi: false, opencode: false };
  }
  if (sessionId.startsWith("opencode:")) {
    return { dsh: false, pi: false, opencode: true };
  }
  return { dsh: true, pi: true, opencode: true };
}

// Pi sessions are plain JSONL (no sqlite backfill cost), so the query path
// syncs them unless the caller scoped to another harness.
function piWants(harness: RecallHarness | "all" | undefined): boolean {
  return harness === undefined || harness === "all" || harness === "pi";
}

const syncOpencodeForQuery = Effect.fn("syncOpencodeForQuery")(function* (
  paths: RecallIndexPaths,
  home: string,
  harness: RecallHarness | "all" | undefined,
  now: number,
  opencodeDbPaths: readonly string[] | undefined,
) {
  if (!opencodeWants(harness)) {
    return null;
  }
  const cold = yield* isOpencodeCold(paths.sqlite);
  if (cold) {
    if (harness === "opencode") {
      return "No OpenCode recall index yet. Run: vcc-brain-helper recall-cross index";
    }
    return null;
  }
  // Lock-tolerant: a concurrent helper holding the write txn must not fail
  // this read. `busy_timeout` makes the sync wait; when it still loses
  // (long backfill, slow sandbox), serve the stale index instead of failing.
  const synced = yield* Effect.result(
    syncOpencodeIndex(paths, opencodeDbPaths ?? defaultOpencodeDbPaths(home), now),
  );
  if (synced._tag === "Failure") {
    if (isSqliteBusyError(synced.failure)) {
      return null;
    }
    return yield* Effect.fail(synced.failure);
  }
  return null;
});

const SELECT_COLUMNS =
  "harness, session_id, project, timestamp, seq, kind, text, pointer, how_to_pull";

// Candidate cap: measured 2026-11-24 on a 22k-turn corpus — worst
// origin depth 149 (long-turn BM25 burial), latency flat 7–25ms from
// 50 to 5000. 500 covers ~3x the worst observed depth at zero
// latency cost; re-measure if the corpus grows an order of magnitude.
const CANDIDATE_LIMIT = 500;

function escapePhrase(term: string): string {
  return term.replace(/"/g, `""`);
}

function harnessClause(harness: RecallHarness | "all" | undefined): string {
  return harness === undefined || harness === "all" ? "" : " AND harness = ? ";
}

function harnessArgs(harness: RecallHarness | "all" | undefined): readonly unknown[] {
  return harness === undefined || harness === "all" ? [] : [harness];
}

function collectRecords(rows: unknown): SessionRecord[] {
  const records: SessionRecord[] = [];
  if (!Array.isArray(rows)) {
    return records;
  }
  for (const row of rows) {
    const record = rowToRecord(row);
    if (record !== null) {
      records.push(record);
    }
  }
  return records;
}

// Narrow-then-fetch: selecting wide `text` rows inside the ORDER BY
// spills the sorter to temp files, which sandboxed runs cannot create
// (SQLITE_CANTOPEN past ~50 wide rows). Sort narrow rowids in memory,
// then point-fetch the winners; the JS re-sort preserves candidate
// order for the single core re-sort downstream. Callers must cap input
// at CANDIDATE_LIMIT: the single IN list is only safe bounded.
function fetchOrdered(db: SqliteDatabase, ids: readonly unknown[]): unknown[] {
  const rowids = ids
    .map(id => (typeof id === "number" ? id : Number((id as Record<string, unknown>).rowid)))
    .filter(id => Number.isInteger(id));
  if (rowids.length === 0) {
    return [];
  }
  const order = new Map(rowids.map((id, at) => [id, at]));
  const position = (row: Record<string, unknown>): number =>
    order.get(Number(row.rowid)) ?? Number.MAX_SAFE_INTEGER;
  const rows = db
    .prepare(
      `SELECT rowid AS rowid, ${SELECT_COLUMNS} FROM turns WHERE rowid IN (${rowids.map(() => "?").join(",")})`,
    )
    .all(...rowids) as Array<Record<string, unknown>>;
  rows.sort((a, b) => position(a) - position(b));
  return rows;
}

// `MATCH` misses on punctuation/single characters or throws on FTS syntax:
// the caller treats empty-or-throw as the signal for the `instr` fallback.
function matchCandidates(
  db: SqliteDatabase,
  keywords: readonly string[],
  harness: RecallHarness | "all" | undefined,
): SessionRecord[] {
  const terms = keywords.map(keyword => keyword.trim()).filter(term => term !== "");
  if (terms.length === 0) {
    return [];
  }
  const match = terms.map(term => `"${escapePhrase(term)}"`).join(" AND ");
  const ids = db
    .prepare(
      `SELECT rowid AS rowid FROM turns WHERE turns MATCH ?${harnessClause(harness)} ORDER BY bm25(turns) LIMIT ${CANDIDATE_LIMIT}`,
    )
    .all(match, ...harnessArgs(harness));
  return collectRecords(fetchOrdered(db, ids as readonly unknown[]));
}

function instrCandidates(
  db: SqliteDatabase,
  keywords: readonly string[],
  harness: RecallHarness | "all" | undefined,
): SessionRecord[] {
  const terms = keywords.map(keyword => keyword.trim().toLowerCase()).filter(term => term !== "");
  if (terms.length === 0) {
    return [];
  }
  const conditions = terms.map(() => "instr(lower(text), ?) > 0").join(" AND ");
  const ids = db
    .prepare(
      `SELECT rowid AS rowid FROM turns WHERE ${conditions}${harnessClause(harness)} ORDER BY timestamp DESC LIMIT ${CANDIDATE_LIMIT}`,
    )
    .all(...terms, ...harnessArgs(harness));
  return collectRecords(fetchOrdered(db, ids as readonly unknown[]));
}

function carriesFallbackSignals(keywords: readonly string[]): boolean {
  return keywords.some(keyword => keyword.trim().length <= 1 || /[^\p{L}\p{N}\s]/u.test(keyword));
}

// Exact session-id lookup: `rankRecall` scores `record.text` only and drops
// out-of-scope rows, so a query for `ses_…` (or `opencode:ses_…`) otherwise
// returns the sessions that *mention* the id while the session itself stays
// invisible — exactly the incident triage failure. A single token that looks
// like a session id therefore bypasses both text scoring and the scope
// filter: ids are globally unique, so scope must never hide them.
// Bare ids expand to every harness prefix (`dsh:`, `opencode:`, `pi:`);
// an explicit `--harness` narrows the expansion. Multi-keyword queries
// keep the text path only — one extra full-scan equality check per
// single-word query is the bounded cost (CANDIDATE_LIMIT narrow ids first,
// wide rows point-fetched via `fetchOrdered` like every other path).
const EXACT_ID_HARNESS_PREFIXES = ["dsh", "opencode", "pi"] as const;

function looksLikeSessionId(token: string): boolean {
  if (/^(dsh|opencode|pi):\S+$/.test(token)) {
    return true;
  }
  if (/^ses_[A-Za-z0-9_-]+$/.test(token)) {
    return true;
  }
  if (/^[0-9a-fA-F-]{8,}$/.test(token) && /[0-9]/.test(token)) {
    return true;
  }
  return token.length >= 20 && /^\S+$/.test(token);
}

function exactIdSessionIds(
  token: string,
  harness: RecallHarness | "all" | undefined,
): readonly string[] | null {
  if (!looksLikeSessionId(token)) {
    return null;
  }
  const prefixed = token.match(/^(dsh|opencode|pi):(\S+)$/);
  if (prefixed !== null) {
    const [, prefix] = prefixed;
    if (harness !== undefined && harness !== "all" && harness !== prefix) {
      return null;
    }
    return [token];
  }
  if (harness !== undefined && harness !== "all") {
    return [`${harness}:${token}`];
  }
  return [token, ...EXACT_ID_HARNESS_PREFIXES.map(prefix => `${prefix}:${token}`)];
}

export function exactIdCandidates(
  db: SqliteDatabase,
  keywords: readonly string[],
  harness: RecallHarness | "all" | undefined,
): SessionRecord[] {
  const terms = keywords.map(keyword => keyword.trim()).filter(term => term !== "");
  if (terms.length !== 1) {
    return [];
  }
  const ids = exactIdSessionIds(terms[0] as string, harness);
  if (ids === null) {
    return [];
  }
  let rows: unknown[];
  try {
    rows = db
      .prepare(
        `SELECT rowid AS rowid FROM turns WHERE session_id IN (${ids.map(() => "?").join(",")}) ORDER BY CAST(seq AS INTEGER) ASC LIMIT ${CANDIDATE_LIMIT}`,
      )
      .all(...ids) as unknown[];
  } catch {
    return [];
  }
  return collectRecords(fetchOrdered(db, rows as readonly unknown[]));
}

// Resolve the stored id for a recall pull. The index keys every row by the
// harness-prefixed id (`opencode:ses_…`), but triage pastes the bare id.
// Exact match first (zero extra cost on the common path); on `not-found`
// with a bare id, probe the harness-prefixed variants before giving up.
function resolveRecallSessionId(db: SqliteDatabase, sessionId: string): string {
  if (sessionId.includes(":")) {
    return sessionId;
  }
  const direct = db.prepare("SELECT 1 AS x FROM turns WHERE session_id = ? LIMIT 1").get(sessionId);
  if (direct !== undefined) {
    return sessionId;
  }
  for (const prefix of EXACT_ID_HARNESS_PREFIXES) {
    const candidate = `${prefix}:${sessionId}`;
    const found = db
      .prepare("SELECT 1 AS x FROM turns WHERE session_id = ? LIMIT 1")
      .get(candidate);
    if (found !== undefined) {
      return candidate;
    }
  }
  return sessionId;
}

// Await a sync Effect but survive lock contention: `busy_timeout` already
// makes the loser wait; when it still loses, the read proceeds on the
// stale index instead of failing. Non-busy failures rethrow — a corrupt
// store must stay loud, only contention degrades gracefully.
function tolerateSyncBusy<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | null, E, R> {
  return Effect.result(effect).pipe(
    Effect.flatMap(result => {
      if (result._tag === "Success") {
        return Effect.succeed(result.success as A | null);
      }
      if (isSqliteBusyError(result.failure)) {
        return Effect.succeed(null);
      }
      return Effect.fail(result.failure as E);
    }),
  );
}

export function searchCandidates(
  db: SqliteDatabase,
  keywords: readonly string[],
  harness: RecallHarness | "all" | undefined,
): { readonly records: readonly SessionRecord[]; readonly fallback: boolean } {
  let matched: SessionRecord[] = [];
  try {
    matched = matchCandidates(db, keywords, harness);
  } catch {
    matched = [];
  }
  if (matched.length > 0 && !carriesFallbackSignals(keywords)) {
    return { records: matched, fallback: false };
  }
  // Union, never replace: a query that matched under FTS5 must not come
  // back empty because the fallback path missed. Dedupe on pointer.
  const extra = instrCandidates(db, keywords, harness);
  const seen = new Set(matched.map(record => record.pointer));
  const records = [...matched];
  for (const record of extra) {
    if (!seen.has(record.pointer)) {
      seen.add(record.pointer);
      records.push(record);
    }
  }
  return { records, fallback: matched.length === 0 };
}

export function renderHit(hit: RecallHit, policy: Partial<RedactPolicy> | null): string {
  // Cross-session excerpts are other sessions' data surfacing in this
  // session as new exposure: scrub the model-bound excerpt through the
  // resolved project policy (default-on when unconfigured). Stores stay
  // raw on disk; the adapters double-scrub at their own boundary, and
  // full-session `recall` pulls scrub at this source too, so no tool
  // output places a secret into a turn. scrubToolContent fails closed to
  // a fixed refusal, never raw text.
  const excerpt = `${RECALL_CROSS_EXCERPT_HEADER} ${scrubToolContent(hit.excerpt, policy)}`;
  return [
    `- [${hit.record.sessionId}#seq=${hit.record.seq}] (${hit.record.harness}/${hit.record.kind}) ${excerpt}`,
    `  ${hit.record.howToPull}`,
  ].join("\n");
}

// On-demand sync, then search, then the single core re-sort. A missing or
// empty index is a clean error directing the user to index first — never a
// silent auto-backfill, never a stack trace.
export const queryRecall = Effect.fn("queryRecall")(function* (
  paths: RecallIndexPaths,
  sessionsRoot: string,
  options: RecallQueryOptions,
  home: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem.stat(paths.sqlite).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (!exists) {
    return {
      exitCode: 2 as const,
      output: "No recall index yet. Run: vcc-brain-helper recall-cross index",
      hits: [] as const,
    };
  }
  const scope = querySyncScope(options.harness);
  if (scope.dsh) {
    yield* tolerateSyncBusy(syncDshIndex(paths, sessionsRoot, options.now));
  }
  if (scope.pi) {
    yield* tolerateSyncBusy(syncPiIndex(paths, defaultPiSessionsRoot(home), options.now));
  }
  const opencodeError = yield* syncOpencodeForQuery(
    paths,
    home,
    options.harness,
    options.now,
    options.opencodeDbPaths,
  );
  if (opencodeError !== null) {
    return { exitCode: 2 as const, output: opencodeError, hits: [] as const };
  }
  const db = yield* Effect.promise(() => openDatabase(paths.sqlite));
  try {
    const { records } = searchCandidates(db, options.keywords, options.harness);
    // Exact-id rows bypass text scoring and the scope filter (ids are
    // globally unique): they lead, text hits follow deduped. Without this
    // the incident session itself loses to its own mentioners.
    const exactRecords = exactIdCandidates(db, options.keywords, options.harness);
    if (records.length === 0 && exactRecords.length === 0) {
      return { exitCode: 0 as const, output: "No matching turns.", hits: [] as const };
    }
    const topN = options.topN ?? DEFAULT_RECALL_CROSS_TOP_N;
    const exactHits: RecallHit[] = exactRecords.slice(0, Math.max(0, topN)).map(record => ({
      record,
      score: Number.MAX_SAFE_INTEGER,
      // Scrub before cutting, same as rankRecall below: a secret straddling
      // the window edge would otherwise survive undetectable.
      excerpt: cutExcerpt(scrubToolContent(record.text, options.redactPolicy), options.keywords),
    }));
    const exactPointers = new Set(exactHits.map(hit => hit.record.pointer));
    const hits = rankRecall(
      records,
      {
        keywords: options.keywords,
        scope: { project: options.project, peers: options.peers },
        redactPolicy: options.redactPolicy,
        harness: options.harness,
        topN,
      },
      options.now,
    );
    const merged = [...exactHits];
    for (const hit of hits) {
      if (merged.length >= Math.max(0, topN)) {
        break;
      }
      if (!exactPointers.has(hit.record.pointer)) {
        merged.push(hit);
      }
    }
    if (merged.length === 0) {
      return { exitCode: 0 as const, output: "No matching turns in scope.", hits: [] as const };
    }
    return {
      exitCode: 0 as const,
      output: merged.map(hit => renderHit(hit, options.redactPolicy)).join("\n"),
      hits: merged,
    };
  } finally {
    db.close();
  }
});

// Bounded seq ranges for long sessions (Q3/R2). Seq is already public,
// stable, and append-oriented, so it is the continuation mechanism — no
// opaque cursor state. An unspecified pull returns the first 200 turns and
// reports the returned range, total, and next fromSeq when more turns
// exist; callers may request exact ranges directly. Single-turn pulls keep
// their exact legacy output.
export type RecallSelection =
  | { readonly kind: "single"; readonly seq: number }
  | { readonly kind: "range"; readonly fromSeq: number; readonly toSeq: number | null };

// Default page: the first 200 turns, oldest first.
export const RECALL_DEFAULT_PAGE_SIZE = 200;

// Full-text pull of one indexed session, oldest-first (seq-major). A single selection
// restores one turn; a range or an unspecified pull renders bounded pages
// with range/total/continuation metadata. Unknown ids are a clean
// `not-found`, never a stack trace.
export const recallSessionTurns = Effect.fn("recallSessionTurns")(function* (
  paths: RecallIndexPaths,
  sessionsRoot: string,
  sessionId: string,
  selection: RecallSelection | null,
  now: number,
  home: string,
  opencodeDbPaths: readonly string[] | null,
  // Resolved redaction policy for the model-bound pulls. Null means the
  // default policy (the no-config contract); the adapters double-scrub at
  // their own boundary, so this source-side scrub is the second layer.
  redactPolicy: Partial<RedactPolicy> | null,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem.stat(paths.sqlite).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (!exists) {
    return {
      exitCode: 2 as const,
      output: "No recall index yet. Run: vcc-brain-helper recall-cross index",
    };
  }
  const scope = recallSyncScope(sessionId);
  if (scope.dsh) {
    yield* tolerateSyncBusy(syncDshIndex(paths, sessionsRoot, now));
  }
  // Pi ingest is cheap JSONL (same rationale as the unconditional query
  // sync above): bare unprefixed ids sync Pi too, so a fresh Pi session
  // recalled by raw id cannot miss. The Opencode branch below stays
  // cold-gated for the sqlite backfill cost.
  if (scope.pi) {
    yield* tolerateSyncBusy(syncPiIndex(paths, defaultPiSessionsRoot(home), now));
  }
  if (scope.opencode) {
    const opencodeError = yield* syncOpencodeForQuery(
      paths,
      home,
      sessionId.startsWith("opencode:") ? "opencode" : undefined,
      now,
      opencodeDbPaths ?? undefined,
    );
    if (opencodeError !== null) {
      return { exitCode: 2 as const, output: opencodeError };
    }
  }
  const db = yield* Effect.promise(() => openDatabase(paths.sqlite));
  try {
    // Bare ids (`ses_…`) resolve to their stored prefixed form so triage
    // pastes work without guessing the harness prefix.
    const storedId = resolveRecallSessionId(db, sessionId);
    if (selection !== null && selection.kind === "single") {
      const rows = db
        .prepare(
          `SELECT ${SELECT_COLUMNS} FROM turns WHERE session_id = ? AND CAST(seq AS INTEGER) = ? ORDER BY timestamp ASC, CAST(seq AS INTEGER) ASC LIMIT 200`,
        )
        .all(storedId, selection.seq);
      const records = collectRecords(rows);
      if (records.length === 0) {
        return { exitCode: 0 as const, output: "not-found" };
      }
      const blocks = records.map(
        record =>
          `[${record.sessionId}#seq=${record.seq}] (${record.harness}/${record.kind})\n${RECALL_CROSS_EXCERPT_HEADER} ${scrubToolContent(record.text, redactPolicy)}`,
      );
      return { exitCode: 0 as const, output: blocks.join("\n\n") };
    }
    const fromSeq = selection !== null && selection.kind === "range" ? selection.fromSeq : null;
    const toSeq = selection !== null && selection.kind === "range" ? selection.toSeq : null;
    // Unspecified pulls carry no lower bound: harness seqs are not all
    // 1-based (OpenCode starts at 0), and the legacy unbounded pull
    // returned every row. Only explicit ranges filter.
    const rangeParams: unknown[] = [storedId];
    let rangeSql = `SELECT ${SELECT_COLUMNS} FROM turns WHERE session_id = ?`;
    if (fromSeq !== null) {
      rangeSql += " AND CAST(seq AS INTEGER) >= ?";
      rangeParams.push(fromSeq);
    }
    if (toSeq !== null) {
      rangeSql += " AND CAST(seq AS INTEGER) <= ?";
      rangeParams.push(toSeq);
    }
    // Seq-major ordering makes continuation sound: seqs are monotonic
    // across pages, with timestamps only breaking ties inside one seq
    // group (OpenCode gives a parent message and its tool turns the same
    // seq). One extra row detects truncation without a count query.
    rangeSql += ` ORDER BY CAST(seq AS INTEGER) ASC, timestamp ASC LIMIT ${RECALL_DEFAULT_PAGE_SIZE + 1}`;
    const rows = db.prepare(rangeSql).all(...rangeParams);
    const records = collectRecords(rows);
    if (records.length === 0) {
      return { exitCode: 0 as const, output: "not-found" };
    }
    const totalRow = db
      .prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ?")
      .get(storedId);
    const total = isRecord(totalRow) ? coerceNumber(totalRow.n) : 0;
    const truncated = records.length > RECALL_DEFAULT_PAGE_SIZE;
    let shown = truncated ? records.slice(0, RECALL_DEFAULT_PAGE_SIZE) : records;
    let nextFromSeq: number | null = null;
    if (truncated) {
      // Continuation is the first unshown row's seq, inclusive. Never
      // split a duplicate-seq group across pages: drop the boundary group
      // from this page so the continuation re-reads it whole.
      const boundary = (records[RECALL_DEFAULT_PAGE_SIZE] as SessionRecord).seq;
      nextFromSeq = boundary;
      const complete = shown.filter(record => record.seq < boundary);
      if (complete.length > 0) {
        shown = complete;
      } else {
        // Degenerate group larger than one page (a giant tool fanout):
        // return the entire group in one page instead of looping or
        // dropping rows. Group size is bounded by the message's fanout,
        // not the session length.
        const groupRows = db
          .prepare(
            `SELECT ${SELECT_COLUMNS} FROM turns WHERE session_id = ? AND CAST(seq AS INTEGER) = ? ORDER BY timestamp ASC`,
          )
          .all(storedId, boundary);
        shown = collectRecords(groupRows);
        // Only advertise a continuation when a later row exists inside the
        // requested range: a terminal group (or one ending at toSeq) must
        // not send the caller to an empty page.
        const laterParams: unknown[] = [storedId, boundary];
        let laterSql = "SELECT 1 AS x FROM turns WHERE session_id = ? AND CAST(seq AS INTEGER) > ?";
        if (toSeq !== null) {
          laterSql += " AND CAST(seq AS INTEGER) <= ?";
          laterParams.push(toSeq);
        }
        laterSql += " LIMIT 1";
        nextFromSeq = db.prepare(laterSql).get(...laterParams) === undefined ? null : boundary + 1;
      }
    }
    const seqs = shown.map(record => record.seq);
    const min = Math.min(...seqs);
    const max = Math.max(...seqs);
    const blocks = shown.map(
      record =>
        `[${record.sessionId}#seq=${record.seq}] (${record.harness}/${record.kind})\n${RECALL_CROSS_EXCERPT_HEADER} ${scrubToolContent(record.text, redactPolicy)}`,
    );
    const footer =
      Number.isFinite(min) && Number.isFinite(max)
        ? `[${storedId} range ${min}-${max} of ${total}${nextFromSeq !== null ? `, next fromSeq=${nextFromSeq}` : ""}]`
        : `[${storedId} range ? of ${total}]`;
    return { exitCode: 0 as const, output: `${blocks.join("\n\n")}\n\n${footer}` };
  } finally {
    db.close();
  }
});

export const recallCrossQuery = Effect.fn("recallCrossQuery")(function* (
  context: CliContext,
  keywords: readonly string[],
  options: {
    readonly harness?: string;
    readonly project?: string;
    readonly peers?: readonly string[];
    readonly root?: string | null;
    readonly topN?: number;
    readonly projectDir?: string | null;
    readonly opencodeDbPaths?: readonly string[];
    readonly now: number;
  },
) {
  if (
    options.harness !== undefined
    && options.harness !== "dsh"
    && options.harness !== "opencode"
    && options.harness !== "pi"
    && options.harness !== "all"
  ) {
    return {
      exitCode: 2 as const,
      output: `Unknown harness: ${options.harness}`,
      hits: [] as const,
    };
  }
  if (keywords.map(keyword => keyword.trim()).filter(term => term !== "").length === 0) {
    return {
      exitCode: 2 as const,
      output: "Usage: recall-cross query [--harness dsh|opencode|pi|all] <keywords>",
      hits: [] as const,
    };
  }
  const paths = recallIndexPaths(context.home);
  if (!(yield* recallIndexPresent(paths))) {
    return {
      exitCode: 2 as const,
      output: "No recall index yet. Run: vcc-brain-helper recall-cross index",
      hits: [] as const,
    };
  }
  yield* ensureRecallIndexPaths(paths);
  const peers = yield* resolveMutualPeers(options.projectDir ?? null, options.peers ?? []);
  // Project-file redaction policy for the model-bound excerpts (default-on
  // when unconfigured or broken). Resolved here, at the CLI boundary, so
  // the query core stays a pure function of its options.
  const redactPolicy = yield* readProjectRedactPolicy(options.projectDir ?? context.cwd);
  return yield* queryRecall(
    paths,
    options.root ?? `${context.home}/.dsh/sessions`,
    {
      keywords,
      project: normalizeProject(options.project ?? context.cwd, "home"),
      peers,
      harness: options.harness as RecallHarness | "all" | undefined,
      topN: options.topN,
      now: options.now,
      opencodeDbPaths: options.opencodeDbPaths,
      redactPolicy,
    },
    context.home,
  );
});

export const recallCrossRecall = Effect.fn("recallCrossRecall")(function* (
  context: CliContext,
  sessionId: string,
  selection: RecallSelection | null,
  root: string | null,
  now: number,
  // Project whose `.vcc-brain/config.json` scopes the redaction policy.
  // Explicit null means "no project": the default policy applies.
  projectDir: string | null,
  opencodeDbPaths: readonly string[] | null,
) {
  if (sessionId.trim() === "") {
    return {
      exitCode: 2 as const,
      output:
        "Usage: recall-cross recall <session-id> [--project-dir <path>] [--seq N | --from-seq N [--to-seq M]]",
    };
  }
  const paths = recallIndexPaths(context.home);
  if (!(yield* recallIndexPresent(paths))) {
    return {
      exitCode: 2 as const,
      output: "No recall index yet. Run: vcc-brain-helper recall-cross index",
    };
  }
  yield* ensureRecallIndexPaths(paths);
  // Project-file redaction policy for the model-bound pulls (default-on
  // when unconfigured or broken). Resolved here, at the CLI boundary, so
  // the recall core stays a pure function of its options. Same scope rule
  // as `query`: the stated project, else the helper's cwd.
  const redactPolicy = yield* readProjectRedactPolicy(projectDir ?? context.cwd);
  return yield* recallSessionTurns(
    paths,
    root ?? `${context.home}/.dsh/sessions`,
    sessionId,
    selection,
    now,
    context.home,
    opencodeDbPaths,
    redactPolicy,
  );
});
