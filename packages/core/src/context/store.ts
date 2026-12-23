import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { failure, hasNodeErrorCode, type Result, success } from "../utils.ts";

// Omission store: one plain-text payload file per omission under
// <root>/<sessionID>/<contentID>, with an append-only JSONL mapping index
// (<root>/<sessionID>/index.jsonl) mapping the stable trim key
// (`<callID>:output`; `<callID>:input` keys are legacy leftovers from before
// input omission was removed — still readable, never newly written) to its
// content ID.
//
// Mappings in index.jsonl are never removed and the index file is never
// rewritten: a key keeps its content ID for the lifetime of the session store
// even after its payload file is pruned, so re-trimming never rewrites notice
// text (which would bust prompt caches). A missing payload file with an
// index row is a pruned tombstone. Content IDs are never recycled and payload
// files are created with exclusive-create `wx` so existing bytes can never be
// overwritten. Re-storing an existing key returns its existing ID without
// writing anything. The caller supplies the root (the adapter passes
// `~/.vcc-brain/state/omitted`, legacy `~/.operator/state/` also checked); core
// stays harness-agnostic.

export type OmissionStoreError = {
  readonly path: string;
  readonly cause: unknown;
};

export type OmissionIndexEntry = {
  readonly key: string;
  readonly id: string;
};

export type OmissionBatchItem = {
  readonly key: string;
  readonly content: string;
};

export type BatchStoreResult = {
  // Resolved content ID for every requested key that persisted or already
  // existed. Keys that failed have no entry.
  readonly ids: ReadonlyMap<string, string>;
  // Keys newly persisted by this call (pre-existing keys resolve but are
  // not counted, matching the adapter's receipt semantics).
  readonly stored: ReadonlySet<string>;
  // Keys that could not be persisted; the caller leaves those parts intact.
  readonly failed: ReadonlySet<string>;
};

// Retention policy for one prune run. Null dimensions are skipped, so a
// count-only sweep needs no payload stats and an age-only sweep needs no
// size accounting. Count and byte caps count only live payload files on
// disk (never pruned tombstone rows). `protectedIds` are never evicted.
export type RetentionPolicy = {
  readonly maxAgeMs: number | null;
  readonly maxPayloads: number | null;
  readonly maxBytes: number | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Default per-session retention. Bytes (32 MiB) are the primary disk
// governor; maxPayloads (2,000) is an inode-flood guard only — 200 payloads
// used to evict handles still present in outbound history. Age (30 days)
// is a backstop. Receipts and compaction summaries are never pruned.
export const DEFAULT_RETENTION = {
  maxAgeMs: 30 * DAY_MS,
  maxPayloads: 2000,
  maxBytes: 32 * 1024 * 1024,
};

// Cross-session payload byte ceiling enforced by sweepInactiveOmissions.
export const DEFAULT_GLOBAL_OMISSION_MAX_BYTES = 512 * 1024 * 1024;

// Per-session automatic sweep interval; no timers, callers check on store.
export const OMISSION_FULL_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// Cross-session sweep interval for callers that invoke it once per process.
export const GLOBAL_OMISSION_SWEEP_INTERVAL_MS = DAY_MS;

const INDEX_FILE = "index.jsonl";
const ID_PREFIX = "omitted-";
const PAYLOAD_NAME_PATTERN = /^omitted-\d+$/;

// Grace window before an unindexed payload file may be collected as a crash
// orphan, so a sweep never races storeOmissions between payload write and
// index append.
const ORPHAN_GRACE_MS = 5 * 60 * 1000;

// Per-sessionRoot in-process serialization for store and prune calls.
// Process-local only (no lock files), entries removed once a chain settles.
const sessionChains = new Map<string, Promise<void>>();

function runSessionSerialized<T>(sessionRoot: string, run: () => Promise<T>): Promise<T> {
  const previous = sessionChains.get(sessionRoot) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  sessionChains.set(sessionRoot, settled);
  void settled.then(() => {
    if (sessionChains.get(sessionRoot) === settled) {
      sessionChains.delete(sessionRoot);
    }
  });
  return next;
}

export function shouldRunOmissionSweep(
  lastSweepAt: number | null,
  now: number,
  intervalMs: number,
): boolean {
  return lastSweepAt === null || now - lastSweepAt >= intervalMs;
}

export function storeOmissions(
  root: string,
  sessionID: string,
  items: readonly OmissionBatchItem[],
): Promise<Result<BatchStoreResult, OmissionStoreError>> {
  const sessionRoot = join(root, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return Promise.resolve(failure({ path: sessionRoot, cause: new Error("Unsafe path segment") }));
  }
  return runSessionSerialized(sessionRoot, () => storeOmissionsSerialized(sessionRoot, items));
}

async function storeOmissionsSerialized(
  sessionRoot: string,
  items: readonly OmissionBatchItem[],
): Promise<Result<BatchStoreResult, OmissionStoreError>> {
  const directoryResult = await mkdirSafe(sessionRoot);
  if (!directoryResult.ok) {
    return directoryResult;
  }

  const entriesResult = await readIndex(sessionRoot);
  if (!entriesResult.ok) {
    return entriesResult;
  }

  const known = new Map<string, string>();
  for (const entry of entriesResult.value) {
    if (!known.has(entry.key)) {
      known.set(entry.key, entry.id);
    }
  }

  const ids = new Map<string, string>(known);
  const stored = new Set<string>();
  const failed = new Set<string>();
  const fresh: OmissionIndexEntry[] = [];
  let next = await nextId(sessionRoot, entriesResult.value);

  for (const item of items) {
    if (ids.has(item.key)) {
      continue;
    }
    if (!isSafePathSegment(item.key)) {
      failed.add(item.key);
      continue;
    }
    const written = await writeUniquePayload(sessionRoot, item.content, next);
    if (written === null) {
      failed.add(item.key);
      continue;
    }
    next = written.next;
    ids.set(item.key, written.id);
    stored.add(item.key);
    fresh.push({ key: item.key, id: written.id });
  }

  if (fresh.length > 0) {
    const lines = fresh.map(entry => `${JSON.stringify(entry)}\n`).join("");
    try {
      await appendFile(indexPath(sessionRoot), lines, "utf8");
    } catch (cause) {
      for (const entry of fresh) {
        ids.delete(entry.key);
        stored.delete(entry.key);
        failed.add(entry.key);
      }
      return failure({ path: indexPath(sessionRoot), cause });
    }
  }

  return success({ ids, stored, failed });
}

export async function storeOmission(
  root: string,
  sessionID: string,
  key: string,
  content: string,
): Promise<Result<string, OmissionStoreError>> {
  const batched = await storeOmissions(root, sessionID, [{ key, content }]);
  if (!batched.ok) {
    return batched;
  }
  const id = batched.value.ids.get(key);
  if (id === undefined) {
    return failure({ path: join(root, sessionID), cause: new Error("Omission not persisted") });
  }
  return success(id);
}

export async function readOmission(
  root: string,
  sessionID: string,
  contentID: string,
): Promise<Result<string | null, OmissionStoreError>> {
  const payloadPath = join(root, sessionID, contentID);
  if (!isSafePathSegment(sessionID) || !isSafePathSegment(contentID)) {
    return failure({ path: payloadPath, cause: new Error("Unsafe path segment") });
  }

  try {
    return success(await readFile(payloadPath, "utf8"));
  } catch (cause) {
    return hasNodeErrorCode(cause, "ENOENT")
      ? success(null)
      : failure({ path: payloadPath, cause });
  }
}

// Whether index.jsonl has a mapping row for this content ID. Used only on
// readOmission misses to distinguish pruned tombstones from unknown IDs.
export async function hasOmissionMapping(
  root: string,
  sessionID: string,
  contentID: string,
): Promise<Result<boolean, OmissionStoreError>> {
  if (!isSafePathSegment(sessionID) || !isSafePathSegment(contentID)) {
    return failure({
      path: join(root, sessionID, contentID),
      cause: new Error("Unsafe path segment"),
    });
  }
  const sessionRoot = join(root, sessionID);
  const entries = await readIndex(sessionRoot);
  if (!entries.ok) {
    return entries;
  }
  return success(entries.value.some(entry => entry.id === contentID));
}

// Returns every mapping recorded in index.jsonl, including mappings whose
// payload file has since been pruned (tombstone rows are retained).
export async function listOmissions(
  root: string,
  sessionID: string,
): Promise<Result<readonly OmissionIndexEntry[], OmissionStoreError>> {
  if (!isSafePathSegment(sessionID)) {
    return failure({ path: join(root, sessionID), cause: new Error("Unsafe path segment") });
  }
  return readIndex(join(root, sessionID));
}

export type PruneResult = {
  // Content IDs of payload files unlinked by this run, oldest first.
  readonly removed: readonly string[];
  readonly freedBytes: number;
  // Live payload files left on disk after this sweep (not index row count).
  readonly remaining: number;
};

// Unlinks expired, over-byte, and over-count live payload files for one
// session while leaving every index.jsonl row intact as a tombstone.
// Oldest-first eviction order is ascending numeric content ID (allocation
// order). protectedIds are never evicted. Sized sweeps also collect
// unindexed orphan payloads older than ORPHAN_GRACE_MS; count-only sweeps
// skip stat and orphan collection. Per-file unlink errors other than ENOENT
// skip that file and let the rest of the sweep finish.
export function pruneOmissions(
  root: string,
  sessionID: string,
  policy: RetentionPolicy,
  now: number,
  protectedIds: ReadonlySet<string> | null,
): Promise<Result<PruneResult, OmissionStoreError>> {
  const sessionRoot = join(root, sessionID);
  if (!isSafePathSegment(sessionID)) {
    return Promise.resolve(failure({ path: sessionRoot, cause: new Error("Unsafe path segment") }));
  }
  return runSessionSerialized(sessionRoot, () =>
    pruneOmissionsSerialized(sessionRoot, policy, now, protectedIds),
  );
}

async function pruneOmissionsSerialized(
  sessionRoot: string,
  policy: RetentionPolicy,
  now: number,
  protectedIds: ReadonlySet<string> | null,
): Promise<Result<PruneResult, OmissionStoreError>> {
  let names: string[];
  try {
    names = (await readdir(sessionRoot))
      .filter(name => PAYLOAD_NAME_PATTERN.test(name))
      .sort(comparePayloadNames);
  } catch (cause) {
    if (hasNodeErrorCode(cause, "ENOENT")) {
      return success({ removed: [], freedBytes: 0, remaining: 0 });
    }
    return failure({ path: sessionRoot, cause });
  }
  if (names.length === 0) {
    return success({ removed: [], freedBytes: 0, remaining: 0 });
  }

  const entries = await readIndex(sessionRoot);
  if (!entries.ok) {
    return entries;
  }
  const indexedIds = new Set(entries.value.map(entry => entry.id));

  const needsStats = policy.maxAgeMs !== null || policy.maxBytes !== null;
  const sizeById = new Map<string, number>();
  const ageById = new Map<string, number>();
  if (needsStats) {
    for (const id of names) {
      try {
        const info = await stat(join(sessionRoot, id));
        sizeById.set(id, info.size);
        ageById.set(id, now - info.mtimeMs);
      } catch (cause) {
        if (!hasNodeErrorCode(cause, "ENOENT")) {
          return failure({ path: join(sessionRoot, id), cause });
        }
      }
    }
  }

  // Live candidates confirmed on disk (by stat on sized sweeps, by readdir on
  // count-only sweeps). Tombstone rows without files are absent by construction.
  const present = needsStats ? names.filter(id => sizeById.has(id)) : names;
  const dropIds = new Set<string>();
  const isProtected = (id: string): boolean => protectedIds?.has(id) ?? false;

  if (needsStats) {
    for (const id of present) {
      if (indexedIds.has(id) || isProtected(id)) {
        continue;
      }
      if ((ageById.get(id) ?? 0) > ORPHAN_GRACE_MS) {
        dropIds.add(id);
      }
    }
  }

  if (policy.maxAgeMs !== null) {
    const maxAgeMs = policy.maxAgeMs;
    for (const id of present) {
      if (isProtected(id)) {
        continue;
      }
      const age = ageById.get(id);
      if (maxAgeMs === 0 || (age !== undefined && age > maxAgeMs)) {
        dropIds.add(id);
      }
    }
  }

  if (policy.maxPayloads !== null) {
    const survivors = present.filter(id => !dropIds.has(id));
    const over = survivors.length - policy.maxPayloads;
    if (over > 0) {
      const evictable = survivors.filter(id => !isProtected(id));
      for (const id of evictable.slice(0, over)) {
        dropIds.add(id);
      }
    }
  }

  if (policy.maxBytes !== null) {
    let bytes = 0;
    for (const id of present) {
      if (!dropIds.has(id)) {
        bytes += sizeById.get(id) ?? 0;
      }
    }
    for (const id of present) {
      if (bytes <= policy.maxBytes) {
        break;
      }
      if (dropIds.has(id) || isProtected(id)) {
        continue;
      }
      bytes -= sizeById.get(id) ?? 0;
      dropIds.add(id);
    }
  }

  const removed: string[] = [];
  const goneIds = new Set<string>();
  let freedBytes = 0;
  for (const id of present) {
    if (!dropIds.has(id)) {
      continue;
    }
    try {
      await unlink(join(sessionRoot, id));
      removed.push(id);
      goneIds.add(id);
      freedBytes += sizeById.get(id) ?? 0;
    } catch (cause) {
      if (hasNodeErrorCode(cause, "ENOENT")) {
        goneIds.add(id);
      }
    }
  }

  return success({
    removed,
    freedBytes,
    remaining: present.length - goneIds.size,
  });
}

export type CrossSessionRetention = {
  // Maximum inactivity age of a session's omission payloads before its
  // payload files are swept (index.jsonl is never removed). Null disables.
  readonly inactiveAgeMs: number | null;
  // Global ceiling on payload bytes across all sessions. Null disables.
  readonly maxTotalBytes: number | null;
  // Session IDs excluded from all unlinking by this sweep (both inactivity
  // age and byte cap); their payload bytes still count toward maxTotalBytes.
  readonly excludedSessionIds: ReadonlySet<string>;
};

export type CrossSessionPruneResult = {
  readonly removed: number;
  readonly freedBytes: number;
  readonly sessionsTouched: number;
};

// Sweeps payload files across session directories under root (for shared
// global stores like OpenCode's ~/.vcc-brain/state/omitted). Never removes
// index.jsonl or non-payload files and never follows symlink entries.
// Inactivity uses the newest payload or index mtime measured before any
// unlink in that session, so our own sweep never makes a session look active.
export async function sweepInactiveOmissions(
  root: string,
  policy: CrossSessionRetention,
  now: number,
): Promise<Result<CrossSessionPruneResult, OmissionStoreError>> {
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter(
        entry =>
          entry.isDirectory() && isSafePathSegment(entry.name) && !entry.name.startsWith("."),
      )
      .map(entry => entry.name);
  } catch (cause) {
    if (hasNodeErrorCode(cause, "ENOENT")) {
      return success({ removed: 0, freedBytes: 0, sessionsTouched: 0 });
    }
    return failure({ path: root, cause });
  }

  type CandidateFile = {
    readonly sessionID: string;
    readonly id: string;
    readonly size: number;
    readonly mtimeMs: number;
  };

  const evictablePool: CandidateFile[] = [];
  const touchedSessions = new Set<string>();
  let totalBytes = 0;
  let removedCount = 0;
  let freedBytes = 0;

  const tryRemove = async (sessionID: string, id: string, size: number): Promise<boolean> => {
    try {
      await unlink(join(root, sessionID, id));
      removedCount += 1;
      freedBytes += size;
      touchedSessions.add(sessionID);
      return true;
    } catch (cause) {
      return hasNodeErrorCode(cause, "ENOENT");
    }
  };

  for (const sessionID of dirs) {
    const sessionDir = join(root, sessionID);
    let fileNames: string[];
    try {
      fileNames = (await readdir(sessionDir))
        .filter(name => PAYLOAD_NAME_PATTERN.test(name))
        .sort(comparePayloadNames);
    } catch {
      continue;
    }
    if (fileNames.length === 0) {
      continue;
    }

    const files: Array<{ readonly id: string; readonly size: number; readonly mtimeMs: number }> =
      [];
    let newestMs = 0;
    for (const id of fileNames) {
      try {
        const info = await stat(join(sessionDir, id));
        files.push({ id, size: info.size, mtimeMs: info.mtimeMs });
        if (info.mtimeMs > newestMs) {
          newestMs = info.mtimeMs;
        }
      } catch {
        // Skip concurrently vanished or unreadable payload.
      }
    }
    try {
      const indexInfo = await stat(join(sessionDir, INDEX_FILE));
      if (indexInfo.mtimeMs > newestMs) {
        newestMs = indexInfo.mtimeMs;
      }
    } catch {
      // Missing index.jsonl is fine; payload mtimes still measure activity.
    }
    if (files.length === 0) {
      continue;
    }

    let survivors: typeof files = [];
    if (
      policy.inactiveAgeMs !== null
      && !policy.excludedSessionIds.has(sessionID)
      && now - newestMs > policy.inactiveAgeMs
    ) {
      for (const file of files) {
        const gone = await tryRemove(sessionID, file.id, file.size);
        if (!gone) {
          survivors.push(file);
        }
      }
    } else {
      survivors = files;
    }

    for (const file of survivors) {
      totalBytes += file.size;
      if (!policy.excludedSessionIds.has(sessionID)) {
        evictablePool.push({
          sessionID,
          id: file.id,
          size: file.size,
          mtimeMs: file.mtimeMs,
        });
      }
    }
  }

  if (policy.maxTotalBytes !== null && totalBytes > policy.maxTotalBytes) {
    evictablePool.sort(
      (a, b) =>
        a.mtimeMs - b.mtimeMs
        || comparePayloadNames(a.id, b.id)
        || a.sessionID.localeCompare(b.sessionID),
    );
    for (const candidate of evictablePool) {
      if (totalBytes <= policy.maxTotalBytes) {
        break;
      }
      const gone = await tryRemove(candidate.sessionID, candidate.id, candidate.size);
      if (gone) {
        totalBytes -= candidate.size;
      }
    }
  }

  return success({
    removed: removedCount,
    freedBytes,
    sessionsTouched: touchedSessions.size,
  });
}

async function writeUniquePayload(
  sessionRoot: string,
  content: string,
  startNext: number,
): Promise<{ readonly id: string; readonly next: number } | null> {
  let next = startNext;
  for (;;) {
    const candidate = formatContentID(next);
    next += 1;
    try {
      await writeFile(join(sessionRoot, candidate), content, { encoding: "utf8", flag: "wx" });
      return { id: candidate, next };
    } catch (cause) {
      if (!hasNodeErrorCode(cause, "EEXIST")) {
        return null;
      }
    }
  }
}

async function readIndex(
  sessionRoot: string,
): Promise<Result<readonly OmissionIndexEntry[], OmissionStoreError>> {
  const path = indexPath(sessionRoot);

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    return hasNodeErrorCode(cause, "ENOENT") ? success([]) : failure({ path, cause });
  }

  // Append-only log: malformed lines are skipped, never fatal.
  const entries: OmissionIndexEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed === "object"
        && parsed !== null
        && "key" in parsed
        && "id" in parsed
        && typeof parsed.key === "string"
        && typeof parsed.id === "string"
      ) {
        entries.push({ key: parsed.key, id: parsed.id });
      }
    } catch {
      // Skip malformed line.
    }
  }

  return success(entries);
}

async function mkdirSafe(path: string): Promise<Result<void, OmissionStoreError>> {
  try {
    await mkdir(path, { recursive: true });
    return success(undefined);
  } catch (cause) {
    return failure({ path, cause });
  }
}

function indexPath(sessionRoot: string): string {
  return join(sessionRoot, INDEX_FILE);
}

function numericSuffix(id: string): number {
  if (!id.startsWith(ID_PREFIX)) {
    return 0;
  }
  const value = Number.parseInt(id.slice(ID_PREFIX.length), 10);
  return Number.isNaN(value) || value < 0 ? 0 : value;
}

function comparePayloadNames(a: string, b: string): number {
  return numericSuffix(a) - numericSuffix(b) || a.localeCompare(b);
}

async function nextId(
  sessionRoot: string,
  entries: readonly OmissionIndexEntry[],
): Promise<number> {
  let max = 0;
  for (const entry of entries) {
    const value = numericSuffix(entry.id);
    if (value > max) {
      max = value;
    }
  }
  // Also look at payload filenames on disk: even if an external actor or torn
  // file emptied index.jsonl while payload files survived, never step on them.
  let onDisk: string[] = [];
  try {
    onDisk = await readdir(sessionRoot);
  } catch {
    onDisk = [];
  }
  for (const name of onDisk) {
    if (!PAYLOAD_NAME_PATTERN.test(name)) {
      continue;
    }
    const value = numericSuffix(name);
    if (value > max) {
      max = value;
    }
  }
  return max + 1;
}

function formatContentID(id: number): string {
  return `${ID_PREFIX}${String(id).padStart(3, "0")}`;
}

export function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 && !segment.includes("/") && !segment.includes("\\") && segment !== ".."
  );
}
