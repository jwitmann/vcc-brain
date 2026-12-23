import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import {
  DEFAULT_GLOBAL_OMISSION_MAX_BYTES,
  DEFAULT_RETENTION,
  GLOBAL_OMISSION_SWEEP_INTERVAL_MS,
  hasOmissionMapping,
  listOmissions,
  OMISSION_FULL_SWEEP_INTERVAL_MS,
  pruneOmissions,
  readOmission,
  shouldRunOmissionSweep,
  storeOmission,
  storeOmissions,
  sweepInactiveOmissions,
} from "./store.ts";

const ioControl = vi.hoisted(() => ({
  failOnceFor: null as string | null,
  failAlwaysFor: null as string | null,
  statCalls: 0,
  injectOnNextReaddir: null as { readonly path: string; readonly content: string } | null,
  delayMs: 0,
  activeStoreIoByDir: new Map<string, number>(),
  activePruneIoByDir: new Map<string, number>(),
  sameSessionOverlap: false,
  anyIoOverlap: false,
}));

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  const pathMod = await import("node:path");

  const track = async <T>(
    dir: string,
    role: "store" | "prune",
    body: () => Promise<T>,
  ): Promise<T> => {
    if (ioControl.delayMs === 0) {
      return body();
    }
    const storeMap = ioControl.activeStoreIoByDir;
    const pruneMap = ioControl.activePruneIoByDir;
    let storeTotal = 0;
    for (const count of storeMap.values()) storeTotal += count;
    let pruneTotal = 0;
    for (const count of pruneMap.values()) pruneTotal += count;
    const myMap = role === "store" ? storeMap : pruneMap;
    const otherMap = role === "store" ? pruneMap : storeMap;
    if ((otherMap.get(dir) ?? 0) > 0 || storeTotal + pruneTotal > 0) {
      ioControl.anyIoOverlap = true;
    }
    if ((otherMap.get(dir) ?? 0) > 0) {
      ioControl.sameSessionOverlap = true;
    }
    myMap.set(dir, (myMap.get(dir) ?? 0) + 1);
    try {
      await new Promise(resolve => setTimeout(resolve, ioControl.delayMs));
      return await body();
    } finally {
      myMap.set(dir, (myMap.get(dir) ?? 0) - 1);
    }
  };

  return {
    appendFile: async (path: unknown, data: unknown) => {
      const dir = pathMod.dirname(String(path));
      return track(dir, "store", () =>
        memoryFileSystem.promises.appendFile(String(path), String(data), "utf8"),
      );
    },
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
    readdir: async (path: unknown, options?: unknown) => {
      const result =
        options === undefined
          ? await memoryFileSystem.promises.readdir(String(path))
          : await memoryFileSystem.promises.readdir(
              String(path),
              options as { withFileTypes: true },
            );
      const inject = ioControl.injectOnNextReaddir;
      if (inject !== null) {
        ioControl.injectOnNextReaddir = null;
        await memoryFileSystem.promises.writeFile(inject.path, inject.content, {
          encoding: "utf8",
        });
      }
      return result;
    },
    stat: async (path: unknown) => {
      ioControl.statCalls += 1;
      return memoryFileSystem.promises.stat(String(path));
    },
    unlink: async (path: unknown) => {
      const str = String(path);
      const name = str.slice(str.lastIndexOf("/") + 1);
      const dir = pathMod.dirname(str);
      return track(dir, "prune", async () => {
        if (ioControl.failAlwaysFor !== null && name === ioControl.failAlwaysFor) {
          const cause = new Error(
            "EACCES persistent simulated unlink failure",
          ) as NodeJS.ErrnoException;
          cause.code = "EACCES";
          throw cause;
        }
        if (ioControl.failOnceFor !== null && name === ioControl.failOnceFor) {
          ioControl.failOnceFor = null;
          const cause = new Error("EACCES simulated unlink failure") as NodeJS.ErrnoException;
          cause.code = "EACCES";
          throw cause;
        }
        return memoryFileSystem.promises.unlink(str);
      });
    },
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

const ROOT = "/state/omitted";
const SESSION = "ses_1";

beforeEach(() => {
  vol.reset();
  ioControl.failOnceFor = null;
  ioControl.failAlwaysFor = null;
  ioControl.statCalls = 0;
  ioControl.injectOnNextReaddir = null;
  ioControl.delayMs = 0;
  ioControl.activeStoreIoByDir.clear();
  ioControl.activePruneIoByDir.clear();
  ioControl.sameSessionOverlap = false;
  ioControl.anyIoOverlap = false;
});

test("stores a payload as one plain-text file and returns a content ID", async () => {
  const result = await storeOmission(ROOT, SESSION, "toolu_1:output", "original content");

  expect(result.ok).toBe(true);
  expect(result.ok && result.value).toBe("omitted-001");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("original content");
});

test("re-storing the same key returns the existing ID without rewriting", async () => {
  const first = await storeOmission(ROOT, SESSION, "toolu_1:output", "first body");
  const second = await storeOmission(ROOT, SESSION, "toolu_1:output", "second body");

  expect(first.ok && first.value).toBe("omitted-001");
  expect(second.ok && second.value).toBe("omitted-001");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("first body");
});

test("allocates sequential IDs across distinct keys", async () => {
  const one = await storeOmission(ROOT, SESSION, "toolu_1:output", "a");
  const two = await storeOmission(ROOT, SESSION, "toolu_1:input", "b");
  const three = await storeOmission(ROOT, SESSION, "toolu_2:output", "c");

  expect(one.ok && one.value).toBe("omitted-001");
  expect(two.ok && two.value).toBe("omitted-002");
  expect(three.ok && three.value).toBe("omitted-003");
});

test("reads back stored content and reports absence as null", async () => {
  await storeOmission(ROOT, SESSION, "toolu_1:output", "payload");

  const found = await readOmission(ROOT, SESSION, "omitted-001");
  expect(found.ok && found.value).toBe("payload");

  const missing = await readOmission(ROOT, SESSION, "omitted-404");
  expect(missing.ok && missing.value).toBeNull();
});

test("sessions are isolated by directory", async () => {
  await storeOmission(ROOT, SESSION, "toolu_1:output", "mine");
  const other = await readOmission(ROOT, "ses_other", "omitted-001");

  expect(other.ok && other.value).toBeNull();
});

test("lists index entries, skipping malformed lines", async () => {
  await storeOmission(ROOT, SESSION, "toolu_1:output", "a");
  await storeOmission(ROOT, SESSION, "toolu_2:input", "b");
  const indexPath = `${ROOT}/${SESSION}/index.jsonl`;
  fs.appendFileSync(indexPath, 'not-json\n{"key": 1, "id": 2}\n');

  const entries = await listOmissions(ROOT, SESSION);
  expect(entries.ok && entries.value).toEqual([
    { key: "toolu_1:output", id: "omitted-001" },
    { key: "toolu_2:input", id: "omitted-002" },
  ]);
});

test("rejects path traversal segments", async () => {
  const bad = await storeOmission(ROOT, "../escape", "k", "v");
  expect(bad.ok).toBe(false);

  const badRead = await readOmission(ROOT, SESSION, "../index.jsonl");
  expect(badRead.ok).toBe(false);
});

test("stores a batch with one index read and one append", async () => {
  const result = await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "a" },
    { key: "toolu_1:input", content: "b" },
    { key: "toolu_2:output", content: "c" },
  ]);

  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect([...result.value.ids]).toEqual([
    ["toolu_1:output", "omitted-001"],
    ["toolu_1:input", "omitted-002"],
    ["toolu_2:output", "omitted-003"],
  ]);
  expect([...result.value.stored]).toEqual(["toolu_1:output", "toolu_1:input", "toolu_2:output"]);
  expect(result.value.failed.size).toBe(0);

  // One append carried all three lines.
  const lines = String(fs.readFileSync(`${ROOT}/${SESSION}/index.jsonl`, "utf8"))
    .trimEnd()
    .split("\n");
  expect(lines).toHaveLength(3);
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-002`, "utf8")).toBe("b");
});

test("reuses existing IDs and counts only fresh keys as stored", async () => {
  await storeOmissions(ROOT, SESSION, [{ key: "toolu_1:output", content: "first" }]);
  const second = await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "second" },
    { key: "toolu_2:output", content: "new" },
  ]);

  expect(second.ok).toBe(true);
  if (!second.ok) {
    return;
  }
  expect(second.value.ids.get("toolu_1:output")).toBe("omitted-001");
  expect(second.value.ids.get("toolu_2:output")).toBe("omitted-002");
  expect([...second.value.stored]).toEqual(["toolu_2:output"]);
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("first");
});

test("first occurrence wins for duplicate keys within one batch", async () => {
  const result = await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "first" },
    { key: "toolu_1:output", content: "second" },
  ]);

  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value.ids.get("toolu_1:output")).toBe("omitted-001");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("first");
});

test("marks unsafe keys failed without failing the batch", async () => {
  const result = await storeOmissions(ROOT, SESSION, [
    { key: "../escape", content: "evil" },
    { key: "toolu_1:output", content: "good" },
  ]);

  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect([...result.value.failed]).toEqual(["../escape"]);
  expect(result.value.ids.get("toolu_1:output")).toBe("omitted-001");
  expect(fs.existsSync(`${ROOT}/escape`)).toBe(false);
});

test("rejects an unsafe session for the whole batch", async () => {
  const result = await storeOmissions(ROOT, "../escape", [{ key: "k", content: "v" }]);

  expect(result.ok).toBe(false);
});

test("pruning an empty store is a no-op", async () => {
  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 1, maxPayloads: 1, maxBytes: 1 },
    Date.now(),
    null,
  );

  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value).toEqual({ removed: [], freedBytes: 0, remaining: 0 });
});

test("pruning expires payloads by age while keeping index mappings as tombstones", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "aaa" },
    { key: "toolu_2:output", content: "bb" },
  ]);
  const old = await storeOmissions(ROOT, SESSION, [{ key: "toolu_3:output", content: "c" }]);
  expect(old.ok).toBe(true);

  // Everything is freshly written, so nothing expires at the current time.
  const fresh = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 60 * 1000, maxPayloads: null, maxBytes: null },
    Date.now(),
    null,
  );
  expect(fresh.ok && fresh.value.remaining).toBe(3);

  // Far in the future the same payloads are all expired.
  const expired = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 60 * 1000, maxPayloads: null, maxBytes: null },
    Date.now() + 3600 * 1000,
    null,
  );
  expect(expired.ok).toBe(true);
  if (!expired.ok) {
    return;
  }
  expect(expired.value.removed).toEqual(["omitted-001", "omitted-002", "omitted-003"]);
  expect(expired.value.freedBytes).toBe(6);
  expect(expired.value.remaining).toBe(0);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-001`)).toBe(false);
  const lines = String(fs.readFileSync(`${ROOT}/${SESSION}/index.jsonl`, "utf8"))
    .trimEnd()
    .split("\n");
  expect(lines).toHaveLength(3);
  expect(await readOmission(ROOT, SESSION, "omitted-001")).toEqual({ ok: true, value: null });
  expect(await hasOmissionMapping(ROOT, SESSION, "omitted-001")).toEqual({ ok: true, value: true });
});

test("pruning enforces the payload count cap on the oldest entries", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "a" },
    { key: "toolu_2:output", content: "b" },
    { key: "toolu_3:output", content: "c" },
  ]);

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: 2, maxBytes: null },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value.removed).toEqual(["omitted-001"]);
  expect(result.value.remaining).toBe(2);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-001`)).toBe(false);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-003`)).toBe(true);
});

test("pruning enforces the byte cap keeping the newest payloads", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "aaaa" },
    { key: "toolu_2:output", content: "bb" },
  ]);

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: null, maxBytes: 3 },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value.removed).toEqual(["omitted-001"]);
  expect(result.value.freedBytes).toBe(4);
  expect(result.value.remaining).toBe(1);
});

test("pruning keeps tombstone rows for already-missing payloads without counting them as remaining", async () => {
  await storeOmissions(ROOT, SESSION, [{ key: "toolu_1:output", content: "a" }]);
  fs.unlinkSync(`${ROOT}/${SESSION}/omitted-001`);

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: 10, maxBytes: 1024 },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value.removed).toEqual([]);
  expect(result.value.remaining).toBe(0);
  expect(await listOmissions(ROOT, SESSION)).toEqual({
    ok: true,
    value: [{ key: "toolu_1:output", id: "omitted-001" }],
  });
});

test("pruning with an all-null policy changes nothing", async () => {
  await storeOmissions(ROOT, SESSION, [{ key: "toolu_1:output", content: "a" }]);

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: null, maxBytes: null },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value).toEqual({ removed: [], freedBytes: 0, remaining: 1 });
});

test("pruning rejects an unsafe session", async () => {
  const result = await pruneOmissions(
    ROOT,
    "../escape",
    { maxAgeMs: 1, maxPayloads: 1, maxBytes: 1 },
    Date.now(),
    null,
  );

  expect(result.ok).toBe(false);
});

test("default retention uses 30 days, 2,000 live payloads, and 32 MiB", () => {
  expect(DEFAULT_RETENTION.maxAgeMs).toBe(30 * 24 * 60 * 60 * 1000);
  expect(DEFAULT_RETENTION.maxPayloads).toBe(2000);
  expect(DEFAULT_RETENTION.maxBytes).toBe(32 * 1024 * 1024);
  expect(DEFAULT_GLOBAL_OMISSION_MAX_BYTES).toBe(512 * 1024 * 1024);
  expect(OMISSION_FULL_SWEEP_INTERVAL_MS).toBe(5 * 60 * 1000);
  expect(GLOBAL_OMISSION_SWEEP_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
});

test("maxPayloads counts live payload files rather than tombstone index rows", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "k1", content: "a" },
    { key: "k2", content: "b" },
    { key: "k3", content: "c" },
    { key: "k4", content: "d" },
    { key: "k5", content: "e" },
  ]);

  const first = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: 3, maxBytes: null },
    Date.now(),
    null,
  );
  expect(first.ok && first.value.removed).toEqual(["omitted-001", "omitted-002"]);
  expect(first.ok && first.value.remaining).toBe(3);

  // Five index rows remain, but three live payloads fit maxPayloads: 3.
  const second = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: 3, maxBytes: null },
    Date.now(),
    null,
  );
  expect(second.ok && second.value.removed).toEqual([]);
  expect(second.ok && second.value.remaining).toBe(3);
});

test("protectedIds are never evicted by age, byte, or count caps", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "k1", content: "aaaa" },
    { key: "k2", content: "bb" },
    { key: "k3", content: "cc" },
  ]);

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 0, maxPayloads: 1, maxBytes: 1 },
    Date.now(),
    new Set(["omitted-001"]),
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.removed).toEqual(["omitted-002", "omitted-003"]);
  expect(result.value.remaining).toBe(1);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-001`)).toBe(true);
});

test("maxAgeMs: 0 removes same-millisecond payloads without sleeping when unprotected", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "k1", content: "a" },
    { key: "k2", content: "b" },
  ]);
  const now = Date.now();
  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 0, maxPayloads: null, maxBytes: null },
    now,
    null,
  );
  expect(result.ok && result.value.remaining).toBe(0);
  expect(result.ok && result.value.removed).toEqual(["omitted-001", "omitted-002"]);
});

test("pruned keys never re-mint IDs and nextId stays monotonic after full expiry", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "first" },
    { key: "toolu_2:output", content: "second" },
  ]);
  await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 0, maxPayloads: null, maxBytes: null },
    Date.now(),
    null,
  );

  const retrim = await storeOmissions(ROOT, SESSION, [
    { key: "toolu_1:output", content: "first" },
    { key: "toolu_3:output", content: "third" },
  ]);
  expect(retrim.ok).toBe(true);
  if (!retrim.ok) return;
  // Known key returns its original ID without re-writing the deleted payload.
  expect(retrim.value.ids.get("toolu_1:output")).toBe("omitted-001");
  expect([...retrim.value.stored]).toEqual(["toolu_3:output"]);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-001`)).toBe(false);
  // Brand-new key gets next monotonic ID, never reusing omitted-001.
  expect(retrim.value.ids.get("toolu_3:output")).toBe("omitted-003");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-003`, "utf8")).toBe("third");
});

test("torn or truncated index plus surviving payload files never overwrites existing files", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "k1", content: "original-one" },
    { key: "k2", content: "original-two" },
  ]);
  // Simulate an external/corrupt truncated index that lost higher-numbered lines.
  fs.writeFileSync(`${ROOT}/${SESSION}/index.jsonl`, "");

  const next = await storeOmissions(ROOT, SESSION, [{ key: "k3", content: "third" }]);
  expect(next.ok).toBe(true);
  if (!next.ok) return;
  expect(next.value.ids.get("k3")).toBe("omitted-003");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("original-one");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-002`, "utf8")).toBe("original-two");
});

test("wx exclusive create survives a real EEXIST race after readdir snapshot and retries next ID", async () => {
  // After nextId's readdir snapshots an empty directory, another writer lands
  // omitted-001 on disk. Real wx create must raise EEXIST, never overwrite it.
  ioControl.injectOnNextReaddir = {
    path: `${ROOT}/${SESSION}/omitted-001`,
    content: "concurrent-writer-bytes",
  };

  const result = await storeOmissions(ROOT, SESSION, [{ key: "mine", content: "my-new-bytes" }]);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.ids.get("mine")).toBe("omitted-002");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-001`, "utf8")).toBe("concurrent-writer-bytes");
  expect(fs.readFileSync(`${ROOT}/${SESSION}/omitted-002`, "utf8")).toBe("my-new-bytes");
  expect(String(fs.readFileSync(`${ROOT}/${SESSION}/index.jsonl`, "utf8")).trim()).toBe(
    JSON.stringify({ key: "mine", id: "omitted-002" }),
  );
});

test("concurrent storeOmissions and pruneOmissions serialize per session without overlaps or lost rows", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "seed1", content: "s1" },
    { key: "seed2", content: "s2" },
    { key: "seed3", content: "s3" },
  ]);
  ioControl.delayMs = 4;

  const stores = Array.from({ length: 6 }, (_, i) =>
    storeOmissions(ROOT, SESSION, [{ key: `toolu_${i}:output`, content: `body-${i}` }]),
  );
  const prunes = Array.from({ length: 6 }, () =>
    pruneOmissions(
      ROOT,
      SESSION,
      { maxAgeMs: null, maxPayloads: 2, maxBytes: null },
      Date.now(),
      null,
    ),
  );
  const results = await Promise.all([...stores, ...prunes]);

  expect(ioControl.sameSessionOverlap).toBe(false);
  for (const result of results) {
    expect(result.ok).toBe(true);
  }
  const storedKeys = new Set<string>();
  for (const result of results.slice(0, 6)) {
    if (!result.ok || !("ids" in result.value)) continue;
    for (const key of result.value.stored) storedKeys.add(key);
  }
  expect(storedKeys.size).toBe(6);

  const entries = await listOmissions(ROOT, SESSION);
  expect(entries.ok).toBe(true);
  if (!entries.ok) return;
  const entryIds = new Set(entries.value.map(entry => entry.id));
  for (const key of storedKeys) {
    expect(entries.value.some(entry => entry.key === key)).toBe(true);
  }
  expect(entryIds.size).toBe(entries.value.length);
});

test("serialization mutex still allows concurrent I/O across different session roots", async () => {
  await storeOmissions(ROOT, "ses_other_a", [
    { key: "a1", content: "a" },
    { key: "a2", content: "a" },
    { key: "a3", content: "a" },
  ]);
  ioControl.delayMs = 8;

  await Promise.all([
    storeOmissions(ROOT, SESSION, [
      { key: "k1", content: "one" },
      { key: "k2", content: "two" },
    ]),
    pruneOmissions(
      ROOT,
      "ses_other_a",
      { maxAgeMs: null, maxPayloads: 1, maxBytes: null },
      Date.now(),
      null,
    ),
  ]);

  expect(ioControl.sameSessionOverlap).toBe(false);
  expect(ioControl.anyIoOverlap).toBe(true);
});

test("count-only sweep performs no stat calls and still counts live files", async () => {
  await storeOmissions(ROOT, SESSION, [{ key: "k1", content: "abc" }]);
  ioControl.statCalls = 0;

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: null, maxPayloads: 5, maxBytes: null },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  expect(result.ok && result.value.remaining).toBe(1);
  expect(ioControl.statCalls).toBe(0);
});

test("prune skips a failing unlink and still sweeps other payloads", async () => {
  await storeOmissions(ROOT, SESSION, [
    { key: "k1", content: "a" },
    { key: "k2", content: "b" },
    { key: "k3", content: "c" },
  ]);
  ioControl.failOnceFor = "omitted-001";

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 0, maxPayloads: null, maxBytes: null },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.removed).toEqual(["omitted-002", "omitted-003"]);
  expect(result.value.remaining).toBe(1);
  expect(fs.existsSync(`${ROOT}/${SESSION}/omitted-001`)).toBe(true);
});

test("sized sweeps collect old unindexed orphan payloads after the grace period only", async () => {
  await storeOmissions(ROOT, SESSION, [{ key: "k1", content: "indexed" }]);
  const oldOrphan = `${ROOT}/${SESSION}/omitted-050`;
  const youngOrphan = `${ROOT}/${SESSION}/omitted-051`;
  fs.writeFileSync(oldOrphan, "old orphan");
  fs.writeFileSync(youngOrphan, "young");
  const pastSeconds = Math.floor((Date.now() - 60 * 60 * 1000) / 1000);
  fs.utimesSync(oldOrphan, pastSeconds, pastSeconds);
  fs.writeFileSync(`${ROOT}/${SESSION}/README.txt`, "do not touch");

  const result = await pruneOmissions(
    ROOT,
    SESSION,
    { maxAgeMs: 24 * 60 * 60 * 1000, maxPayloads: null, maxBytes: null },
    Date.now(),
    null,
  );
  expect(result.ok).toBe(true);
  expect(fs.existsSync(oldOrphan)).toBe(false);
  expect(fs.existsSync(youngOrphan)).toBe(true);
  expect(fs.existsSync(`${ROOT}/${SESSION}/README.txt`)).toBe(true);
});

test("hasOmissionMapping reports only recorded mappings in the same session", async () => {
  await storeOmission(ROOT, SESSION, "k1", "v");
  expect(await hasOmissionMapping(ROOT, SESSION, "omitted-001")).toEqual({ ok: true, value: true });
  expect(await hasOmissionMapping(ROOT, SESSION, "omitted-999")).toEqual({
    ok: true,
    value: false,
  });
  expect(await hasOmissionMapping(ROOT, "ses_other", "omitted-001")).toEqual({
    ok: true,
    value: false,
  });
  expect((await hasOmissionMapping(ROOT, "../escape", "omitted-001")).ok).toBe(false);
});

test("shouldRunOmissionSweep triggers on first sweep and once per interval", () => {
  const base = 1_000_000;
  expect(shouldRunOmissionSweep(null, base, OMISSION_FULL_SWEEP_INTERVAL_MS)).toBe(true);
  expect(shouldRunOmissionSweep(base, base + 1000, OMISSION_FULL_SWEEP_INTERVAL_MS)).toBe(false);
  expect(
    shouldRunOmissionSweep(
      base,
      base + OMISSION_FULL_SWEEP_INTERVAL_MS,
      OMISSION_FULL_SWEEP_INTERVAL_MS,
    ),
  ).toBe(true);
});

test("sweepInactiveOmissions removes only inactive session payloads and never index rows or other files", async () => {
  await storeOmissions(ROOT, "ses_old", [{ key: "a", content: "old body" }]);
  await storeOmissions(ROOT, "ses_recent", [{ key: "b", content: "fresh body" }]);
  fs.writeFileSync(`${ROOT}/ses_old/keep.txt`, "preserve");

  const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000;
  fs.utimesSync(`${ROOT}/ses_old/omitted-001`, new Date(oldMs), new Date(oldMs));
  fs.utimesSync(`${ROOT}/ses_old/index.jsonl`, new Date(oldMs), new Date(oldMs));

  const result = await sweepInactiveOmissions(
    ROOT,
    {
      inactiveAgeMs: 30 * 24 * 60 * 60 * 1000,
      maxTotalBytes: null,
      excludedSessionIds: new Set(["ses_recent"]),
    },
    Date.now(),
  );
  expect(result.ok).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_old/omitted-001`)).toBe(false);
  expect(fs.existsSync(`${ROOT}/ses_old/index.jsonl`)).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_old/keep.txt`)).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_recent/omitted-001`)).toBe(true);
});

test("sweepInactiveOmissions enforces the global byte ceiling oldest-first without touching excluded sessions", async () => {
  for (const s of ["ses_1", "ses_2", "ses_excluded"]) {
    await storeOmissions(ROOT, s, [{ key: "k", content: "1234567890" }]);
  }
  const base = Date.now() - 10_000;
  const times: Array<[string, number]> = [
    ["ses_1", base],
    ["ses_2", base + 1000],
    ["ses_excluded", base + 2000],
  ];
  for (const [s, ms] of times) {
    fs.utimesSync(`${ROOT}/${s}/omitted-001`, new Date(ms), new Date(ms));
  }

  // Total is 30 bytes; cap 20 forces dropping oldest non-excluded payload(s) (10 bytes each -> one).
  const result = await sweepInactiveOmissions(
    ROOT,
    { inactiveAgeMs: null, maxTotalBytes: 20, excludedSessionIds: new Set(["ses_excluded"]) },
    Date.now(),
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.removed).toBe(1);
  expect(result.value.freedBytes).toBe(10);
  expect(fs.existsSync(`${ROOT}/ses_1/omitted-001`)).toBe(false);
  expect(fs.existsSync(`${ROOT}/ses_2/omitted-001`)).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_excluded/omitted-001`)).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_1/index.jsonl`)).toBe(true);
});

test("sweepInactiveOmissions on a missing root is a safe no-op", async () => {
  const result = await sweepInactiveOmissions(
    ROOT,
    { inactiveAgeMs: 1000, maxTotalBytes: 1000, excludedSessionIds: new Set() },
    Date.now(),
  );
  expect(result.ok && result.value).toEqual({ removed: 0, freedBytes: 0, sessionsTouched: 0 });
});

test("sweepInactiveOmissions never unlinks excludedSessionIds even when inactivity age is tiny", async () => {
  await storeOmissions(ROOT, "ses_excluded_old", [{ key: "k", content: "protected body" }]);
  const oldMs = Date.now() - 60 * 60 * 1000;
  fs.utimesSync(`${ROOT}/ses_excluded_old/omitted-001`, new Date(oldMs), new Date(oldMs));
  fs.utimesSync(`${ROOT}/ses_excluded_old/index.jsonl`, new Date(oldMs), new Date(oldMs));

  const result = await sweepInactiveOmissions(
    ROOT,
    { inactiveAgeMs: 1000, maxTotalBytes: null, excludedSessionIds: new Set(["ses_excluded_old"]) },
    Date.now(),
  );
  expect(result.ok).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_excluded_old/omitted-001`)).toBe(true);
});

test("sweepInactiveOmissions counts files surviving failed age-unlink toward global byte cap", async () => {
  await storeOmissions(ROOT, "ses_sticky", [
    { key: "a", content: "1234567890" },
    { key: "b", content: "1234567890" },
  ]);
  await storeOmissions(ROOT, "ses_fresh", [{ key: "c", content: "1234567890" }]);
  const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000;
  for (const id of ["omitted-001", "omitted-002"]) {
    fs.utimesSync(`${ROOT}/ses_sticky/${id}`, new Date(oldMs), new Date(oldMs));
  }
  fs.utimesSync(`${ROOT}/ses_sticky/index.jsonl`, new Date(oldMs), new Date(oldMs));

  // ses_sticky's 002 survives age unlink and fails byte-pool unlink too; its 10 bytes
  // must still count toward the 15-byte ceiling so ses_fresh's 10-byte file is evicted.
  ioControl.failAlwaysFor = "omitted-002";
  const result = await sweepInactiveOmissions(
    ROOT,
    { inactiveAgeMs: 24 * 60 * 60 * 1000, maxTotalBytes: 15, excludedSessionIds: new Set() },
    Date.now(),
  );
  expect(result.ok).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_sticky/omitted-002`)).toBe(true);
  expect(fs.existsSync(`${ROOT}/ses_sticky/omitted-001`)).toBe(false);
  expect(fs.existsSync(`${ROOT}/ses_fresh/omitted-001`)).toBe(false);
});
