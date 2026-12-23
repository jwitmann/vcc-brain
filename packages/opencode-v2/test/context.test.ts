import { readReceipts } from "@jwitmann/vcc-brain-core/context/receipts";
import { listOmissions, storeOmission } from "@jwitmann/vcc-brain-core/context/store";
import { countTextTokens } from "@jwitmann/vcc-brain-core/context/tokens";
import { fs, vol } from "memfs";
import { beforeEach, expect, test, vi } from "vitest";

import type { ContextManagementConfig } from "../src/context-config.ts";
import { registerContextHook } from "../src/context.ts";
import { readCompactionSnapshot } from "../src/compaction-snapshot.ts";
import { dispatchEvent } from "../src/events.ts";
import { createContextRuntime, sessionRuntime } from "../src/runtime.ts";

vi.mock("node:fs/promises", async () => {
  const { fs: memoryFileSystem } = await import("memfs");
  return {
    access: memoryFileSystem.promises.access,
    appendFile: memoryFileSystem.promises.appendFile,
    mkdir: memoryFileSystem.promises.mkdir,
    readFile: memoryFileSystem.promises.readFile,
    readdir: memoryFileSystem.promises.readdir,
    rename: memoryFileSystem.promises.rename,
    rm: memoryFileSystem.promises.rm,
    stat: memoryFileSystem.promises.stat,
    unlink: memoryFileSystem.promises.unlink,
    writeFile: memoryFileSystem.promises.writeFile,
  };
});

const SESSION = "ses_test";
const STATE = "/home/.vcc-brain/state";

const CONFIG: ContextManagementConfig = {
  enabled: true,
  ratio: 0.01,
  hardCapTokens: 250000,
  keepRecentTurns: 0,
  compactOnComplete: true,
  compactFloorTokens: 32000,
  omissionRetentionDays: 30,
  omissionMaxBytes: 32 * 1024 * 1024,
  omissionMaxPayloads: 2000,
};

function contextHookFake(window: number | null) {
  const sessionHook = vi.fn();
  const context = {
    session: { hook: sessionHook },
    model: {
      list: vi.fn(async () => ({
        data:
          window === null ? [] : [{ id: "anthropic/claude-sonnet-4", limit: { context: window } }],
      })),
    },
  };
  return { context: context as never, sessionHook };
}

type FakePart = Record<string, unknown>;

function fakeEvent(messages: FakePart[][], roles: readonly string[] | null) {
  return {
    sessionID: SESSION,
    model: { id: "anthropic/claude-sonnet-4", providerID: "anthropic" },
    system: [{ type: "text", text: "preamble" }],
    messages: messages.map((content, index) => ({
      role: roles?.[index] ?? "user",
      content,
    })),
    options: {},
    tools: {},
  };
}

// Wire shape: a user message opens the turn, the assistant message carries
// the tool-call, and a separate tool-role message carries the tool-result,
// linked by call ID.
const CALL_ROLES = ["user", "assistant", "tool"];
const RESULT_INDEX = 2;

// ~15k tokens of natural text, comfortably past the 0.01 ratio of a 100k
// window. Identical-character runs tokenize too efficiently for this.
const BIG_OUTPUT = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ".repeat(1500);

function readCall() {
  const callID = "toolu_1";
  return [
    [{ type: "text", text: "read the report" }],
    [{ type: "tool-call", id: callID, name: "read", input: { filePath: "/tmp/big.txt" } }],
    [
      {
        type: "tool-result",
        id: callID,
        name: "read",
        result: { type: "text", value: BIG_OUTPUT },
      },
    ],
  ];
}

beforeEach(() => {
  vol.reset();
});

test("leaves small sessions untouched and writes no receipt", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );

  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;
  const event = fakeEvent([[{ type: "text", text: "hello" }]], null);

  await hook(event);

  expect(event.messages[0]?.content[0]).toEqual({ type: "text", text: "hello" });
  expect(fs.existsSync(`${STATE}/context-log/${SESSION}.log`)).toBe(false);
  expect(requestCompaction).not.toHaveBeenCalled();
});

test("maintains the recall snapshot on every turn, even below threshold", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const runtime = createContextRuntime();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction: () => undefined,
    },
    runtime,
  );

  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;
  const event = fakeEvent([[{ type: "text", text: "hello" }]], null);

  await hook(event);

  // No receipt for a small session, but the snapshot is maintained so
  // post-compaction turns stay searchable.
  expect(fs.existsSync(`${STATE}/context-log/${SESSION}.log`)).toBe(false);
  const snap = await readCompactionSnapshot(`${STATE}/context-snapshot`, SESSION);
  expect(snap.ok && snap.value?.count).toBe(1);
  expect(JSON.stringify(snap.ok && snap.value !== null ? snap.value.messages : null)).toContain(
    "hello",
  );
  const seenAfterFirst = sessionRuntime(runtime, SESSION).snapshotSeen;
  expect(seenAfterFirst?.count).toBe(1);

  // An unchanged conversation skips the rewrite (same seen reference).
  await hook(event);
  expect(sessionRuntime(runtime, SESSION).snapshotSeen).toBe(seenAfterFirst);

  // Growth refreshes the snapshot.
  const grown = fakeEvent(
    [[{ type: "text", text: "hello" }], [{ type: "text", text: "and more" }]],
    null,
  );
  await hook(grown);
  const refreshed = sessionRuntime(runtime, SESSION).snapshotSeen;
  expect(refreshed).not.toBe(seenAfterFirst);
  expect(refreshed?.count).toBe(2);
  const reread = await readCompactionSnapshot(`${STATE}/context-snapshot`, SESSION);
  expect(
    JSON.stringify(reread.ok && reread.value !== null ? reread.value.messages : null),
  ).toContain("and more");
});

test("trims past the ratio threshold and writes a trim receipt", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const event = fakeEvent(readCall(), CALL_ROLES);
  await hook(event);

  const resultPart = (event.messages[RESULT_INDEX]?.content[0] ?? {}) as {
    result: { value: string };
  };
  expect(resultPart.result.value).toContain("<tool-output-omission-notice>");
  expect(resultPart.result.value).toContain("Content ID: omitted-001");

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  const receipt = receipts.ok ? receipts.value[0] : null;
  expect(receipt).toMatchObject({ kind: "trim", trigger: "ratio" });
});

test("re-trimming after a restart reuses the same omission ID", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // Untrimmable user bulk keeps the post-trim estimate over threshold, so
  // the first fire also requests a compaction.
  const bulky = () => [
    [{ type: "text", text: "lorem ipsum dolor sit amet ".repeat(800) }],
    ...readCall(),
  ];
  const bulkyRoles = ["user", "user", "assistant", "tool"];
  const bulkyResultIndex = 3;

  const first = fakeEvent(bulky(), bulkyRoles);
  await hook(first);
  const firstNotice = (
    (first.messages[bulkyResultIndex]?.content[0] ?? {}) as { result: { value: string } }
  ).result.value;
  expect(requestCompaction).toHaveBeenCalledTimes(1);

  // A fresh runtime (process restart) re-plans the same trim; the store still
  // holds the key, so the rebuilt notice is byte-identical.
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hookAfterRestart = sessionHook.mock.calls[1]?.[1] as (event: unknown) => Promise<void>;
  const second = fakeEvent(bulky(), bulkyRoles);
  await hookAfterRestart(second);
  const secondNotice = (
    (second.messages[bulkyResultIndex]?.content[0] ?? {}) as { result: { value: string } }
  ).result.value;

  expect(secondNotice).toContain("Content ID: omitted-001");
  expect(secondNotice).toBe(firstNotice);

  // The restart inherited the dedup state from the receipt log: the trim
  // still applies, but no second receipt and no second compaction request.
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("trims and requests compaction while shaping stands down", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
      isCurrent: () => true,
      isShapingActive: () => false,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // ~30k tokens of context; trimming removes almost nothing, so enforcement
  // still requests a compaction even with an external shaping engine present.
  await hook(fakeEvent([[{ type: "text", text: "word ".repeat(40000) }]], null));
  expect(requestCompaction).toHaveBeenCalledTimes(1);

  // The trim is receipted as usual...
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);

  // ...but no recall snapshot is maintained: nothing of ours reads it while
  // the owning engine shapes compactions.
  const snap = await readCompactionSnapshot(`${STATE}/context-snapshot`, SESSION);
  expect(snap.ok && snap.value).toBeNull();
});

test("skips the compaction request after a failed compaction without growth", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  const deps = {
    config: CONFIG,
    stateDirectory: STATE,
    isBrainAvailable: () => true,
    requestCompaction,
  };
  const runtime = createContextRuntime();
  registerContextHook(context, deps, runtime);
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // ~30k tokens of context; trimming removes almost nothing, so the first
  // fire requests a compaction.
  await hook(fakeEvent([[{ type: "text", text: "word ".repeat(40000) }]], null));
  expect(requestCompaction).toHaveBeenCalledTimes(1);

  // The host attempted our compaction and failed: the request path must not
  // re-request without real growth, or it adds a second driver to the
  // host's retry loop.
  await dispatchEvent(
    { type: "session.compaction.failed", data: { sessionID: SESSION } },
    deps,
    runtime,
  );
  // ~60k tokens: growth the trigger dedup would fire on.
  await hook(fakeEvent([[{ type: "text", text: "word ".repeat(80000) }]], null));

  // The trims still apply and stay receipted; only the second compaction
  // request is suppressed.
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(2);
  expect(requestCompaction).toHaveBeenCalledTimes(1);
});

test("requests compaction when the estimate stays over threshold after trim", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // ~30k tokens of context; trimming removes almost nothing.
  await hook(fakeEvent([[{ type: "text", text: "word ".repeat(40000) }]], null));

  expect(requestCompaction).toHaveBeenCalledWith(SESSION, "ratio");
});

test("a stale mode key is ignored: snapshots, trim, and compaction requests still run", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: { ...CONFIG, mode: "vcc" } as unknown as ContextManagementConfig,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // Untrimmable bulk text keeps the post-trim estimate over threshold, so
  // the hook requests a threshold compaction — alongside the trim of the
  // tool result below. The stale mode key is not part of the config type
  // and changes nothing: snapshot maintenance runs as normal.
  const event = fakeEvent(
    [[{ type: "text", text: "word ".repeat(40000) }], ...readCall()],
    ["user", ...CALL_ROLES],
  );
  await hook(event);

  const resultPart = (event.messages[RESULT_INDEX + 1]?.content[0] ?? {}) as {
    result: { value: string };
  };
  expect(resultPart.result.value).toContain("<tool-output-omission-notice>");
  expect(requestCompaction).toHaveBeenCalledWith(SESSION, "ratio");
  expect(fs.existsSync(`${STATE}/context-snapshot/${SESSION}.json`)).toBe(true);
  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({ kind: "trim" });
});

test("ratio cannot fire when the model window is unknown", async () => {
  const { context, sessionHook } = contextHookFake(null);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const event = fakeEvent(readCall(), CALL_ROLES);
  await hook(event);

  const result = (
    (event.messages[RESULT_INDEX]?.content[0] ?? {}) as { result: { value: string } | null }
  ).result;
  expect(result?.value).toBe(BIG_OUTPUT);
  expect(requestCompaction).not.toHaveBeenCalled();
});

test("stays off and records one refusal when the Brain is unavailable", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => false,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const first = fakeEvent(readCall(), CALL_ROLES);
  await hook(first);
  const second = fakeEvent(readCall(), CALL_ROLES);
  await hook(second);

  // Untouched: full output survives, no trim, no compaction.
  const result = ((first.messages[RESULT_INDEX]?.content[0] ?? {}) as { result: { value: string } })
    .result;
  expect(result.value).toBe(BIG_OUTPUT);
  expect(requestCompaction).not.toHaveBeenCalled();

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok && receipts.value).toHaveLength(1);
  expect(receipts.ok ? receipts.value[0] : null).toMatchObject({
    kind: "refusal",
    reason: "brain-unavailable",
  });
});

test("leaves parts intact when the omission store fails", async () => {
  // A file where the state directory should be makes every store and receipt
  // write fail; trimming degrades to a no-op instead of failing the request.
  fs.mkdirSync("/home/.vcc-brain", { recursive: true });
  fs.writeFileSync(STATE, "blocking");
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const event = fakeEvent(readCall(), CALL_ROLES);
  await hook(event);

  const result = (
    (event.messages[RESULT_INDEX]?.content[0] ?? {}) as { result: { value: string } | null }
  ).result;
  expect(result?.value).toBe(BIG_OUTPUT);
  // Still over threshold with nothing removed, so compaction is requested.
  expect(requestCompaction).toHaveBeenCalledWith(SESSION, "ratio");
});

test("surfaces a failed trim receipt once and still applies the trim", async () => {
  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  const reportReceiptFailure = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  // Block the receipt path: the log file position holds a directory, so the
  // append fails while omission payloads still persist.
  fs.mkdirSync(`${STATE}/context-log`, { recursive: true });
  fs.mkdirSync(`${STATE}/context-log/${SESSION}.log`);

  const event = fakeEvent(readCall(), CALL_ROLES);
  await hook(event);

  const resultPart = (event.messages[RESULT_INDEX]?.content[0] ?? {}) as {
    result: { value: string };
  };
  expect(resultPart.result.value).toContain("<tool-output-omission-notice>");
  expect(reportReceiptFailure).toHaveBeenCalledTimes(1);
  expect(reportReceiptFailure).toHaveBeenCalledWith(SESSION, "trim");
});

test("trim receipt counts total reduction and replaced parts including pre-existing keys", async () => {
  await storeOmission(`${STATE}/omitted`, SESSION, "toolu_1:output", BIG_OUTPUT);

  const { context, sessionHook } = contextHookFake(100000);
  const requestCompaction = vi.fn();
  registerContextHook(
    context,
    {
      config: CONFIG,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const extraCall = [
    [{ type: "text", text: "read second report" }],
    [{ type: "tool-call", id: "toolu_2", name: "read", input: { filePath: "/tmp/other.txt" } }],
    [
      {
        type: "tool-result",
        id: "toolu_2",
        name: "read",
        result: { type: "text", value: BIG_OUTPUT },
      },
    ],
  ];
  const event = fakeEvent(
    [...readCall(), ...extraCall],
    ["user", "assistant", "tool", "user", "assistant", "tool"],
  );
  await hook(event);

  const notice1 = ((event.messages[2]?.content[0] ?? {}) as { result: { value: string } }).result
    .value;
  const notice2 = ((event.messages[5]?.content[0] ?? {}) as { result: { value: string } }).result
    .value;
  expect(notice1).toContain("omitted-001");
  expect(notice2).toContain("omitted-002");

  const receipts = await readReceipts(`${STATE}/context-log`, SESSION);
  expect(receipts.ok).toBe(true);
  if (!receipts.ok || receipts.value[0] === undefined) return;
  const receipt = receipts.value[0];
  expect(receipt.kind).toBe("trim");
  if (receipt.kind !== "trim") return;
  expect(receipt.omissions).toBe(2);
  const expectedRemoved =
    Math.max(0, countTextTokens(BIG_OUTPUT) - countTextTokens(notice1))
    + Math.max(0, countTextTokens(BIG_OUTPUT) - countTextTokens(notice2));
  expect(receipt.removed).toBe(expectedRemoved);
});

test("auto retention prunes old payloads to maxPayloads without dropping index rows or re-minting IDs", async () => {
  for (let i = 1; i <= 3; i++) {
    await storeOmission(`${STATE}/omitted`, SESSION, `toolu_old${i}:output`, BIG_OUTPUT);
  }
  const autoConfig: ContextManagementConfig = { ...CONFIG, omissionMaxPayloads: 3 };
  const { context, sessionHook } = contextHookFake(100000);
  registerContextHook(
    context,
    {
      config: autoConfig,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction: () => undefined,
    },
    createContextRuntime(),
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  const partsOf = () => [
    [{ type: "text", text: "start" }],
    ...[1, 2, 3].flatMap(i => [
      [{ type: "tool-call", id: `toolu_old${i}`, name: "read", input: { filePath: `/f${i}` } }],
      [
        {
          type: "tool-result",
          id: `toolu_old${i}`,
          name: "read",
          result: { type: "text", value: BIG_OUTPUT },
        },
      ],
    ]),
    [{ type: "tool-call", id: "toolu_fresh", name: "read", input: { filePath: "/new" } }],
    [
      {
        type: "tool-result",
        id: "toolu_fresh",
        name: "read",
        result: { type: "text", value: BIG_OUTPUT },
      },
    ],
  ];
  const roles = [
    "user",
    "assistant",
    "tool",
    "assistant",
    "tool",
    "assistant",
    "tool",
    "assistant",
    "tool",
  ];
  const noticeAt = (messages: Array<{ content: unknown[] }>, index: number): string => {
    const message = messages[index];
    if (!message) throw new Error(`missing message ${index}`);
    const part = message.content[0] as { result?: { value?: unknown } } | undefined;
    if (!part?.result || typeof part.result.value !== "string") {
      throw new Error(`missing result string at ${index}`);
    }
    return part.result.value;
  };
  const resultIndices = [2, 4, 6, 8];

  const first = fakeEvent(partsOf(), roles);
  await hook(first);
  const firstNotices = resultIndices.map(idx => noticeAt(first.messages, idx));
  for (const notice of firstNotices) {
    expect(notice).toContain("<tool-output-omission-notice>");
  }
  expect(firstNotices[0]).toContain("omitted-001");
  expect(firstNotices[3]).toContain("omitted-004");

  // maxPayloads=3 and 4 live payloads with omitted-004 protected: omitted-001 unlinked.
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-001`)).toBe(false);
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-004`)).toBe(true);
  const mappings = await listOmissions(`${STATE}/omitted`, SESSION);
  expect(mappings.ok && mappings.value.length).toBe(4);

  // Fresh host pass still carries original untrimmed outputs: notices stay byte-identical.
  const second = fakeEvent(partsOf(), roles);
  await hook(second);
  const secondNotices = resultIndices.map(idx => noticeAt(second.messages, idx));
  expect(secondNotices).toEqual(firstNotices);
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-001`)).toBe(false);
});

function setupRetentionHook(config: ContextManagementConfig) {
  const { context, sessionHook } = contextHookFake(100000);
  const runtime = createContextRuntime();
  registerContextHook(
    context,
    {
      config,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      reportReceiptFailure: () => undefined,
      requestCompaction: () => undefined,
    },
    runtime,
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;
  return { hook, runtime };
}

test("full sweep byte cap prunes non-protected payloads and 5-minute throttle skips and resumes sweeps", async () => {
  const seeded = await storeOmission(`${STATE}/omitted`, SESSION, "toolu_old:output", BIG_OUTPUT);
  expect(seeded.ok).toBe(true);
  const cfg: ContextManagementConfig = {
    ...CONFIG,
    omissionMaxBytes: 10_000,
    omissionMaxPayloads: null,
    omissionRetentionDays: null,
  };
  const { hook, runtime } = setupRetentionHook(cfg);

  await hook(fakeEvent(readCall(), CALL_ROLES));
  expect(sessionRuntime(runtime, SESSION).lastOmissionFullSweepAt).not.toBeNull();
  // Seeded key was not freshly stored by this hook pass (unprotected); batch's fresh file was protected.
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/${seeded.ok ? seeded.value : ""}`)).toBe(false);

  const secondSeed = await storeOmission(
    `${STATE}/omitted`,
    SESSION,
    "toolu_old2:output",
    BIG_OUTPUT,
  );
  expect(secondSeed.ok).toBe(true);
  const secondId = secondSeed.ok ? secondSeed.value : "";
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/${secondId}`)).toBe(true);

  // Within 5 minutes: full sweep skipped, secondSeed payload survives.
  await hook(fakeEvent(readCall(), CALL_ROLES));
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/${secondId}`)).toBe(true);

  // Past 5 minutes: full sweep runs again and evicts non-protected secondSeed payload.
  sessionRuntime(runtime, SESSION).lastOmissionFullSweepAt = Date.now() - 10 * 60 * 1000;
  await hook(fakeEvent(readCall(), CALL_ROLES));
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/${secondId}`)).toBe(false);
});

test("full sweep age cap via omissionRetentionDays prunes aged payloads and keeps fresh ones", async () => {
  const seeded = await storeOmission(
    `${STATE}/omitted`,
    SESSION,
    "toolu_aged:output",
    "aged payload body",
  );
  expect(seeded.ok).toBe(true);
  const agedId = seeded.ok ? seeded.value : "";
  const agedPath = `${STATE}/omitted/${SESSION}/${agedId}`;
  const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(agedPath, fortyDaysAgo, fortyDaysAgo);

  const cfg: ContextManagementConfig = {
    ...CONFIG,
    omissionRetentionDays: 30,
    omissionMaxBytes: null,
    omissionMaxPayloads: null,
  };
  const { hook } = setupRetentionHook(cfg);
  await hook(fakeEvent(readCall(), CALL_ROLES));

  expect(fs.existsSync(agedPath)).toBe(false);
  const mappings = await listOmissions(`${STATE}/omitted`, SESSION);
  expect(mappings.ok && mappings.value.length).toBe(2);
  const freshIds = mappings.ok
    ? mappings.value.map(entry => entry.id).filter(id => id !== agedId)
    : [];
  for (const id of freshIds) {
    expect(fs.existsSync(`${STATE}/omitted/${SESSION}/${id}`)).toBe(true);
  }
});

test("cross-session sweep runs on first store, cleans expired other sessions, and is throttled 24h", async () => {
  await storeOmission(`${STATE}/omitted`, "ses_expired_other", [
    { key: "k1", content: "expired session payload" },
  ]);
  const oldPath = `${STATE}/omitted/ses_expired_other/omitted-001`;
  const oldIndex = `${STATE}/omitted/ses_expired_other/index.jsonl`;
  const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldPath, fortyDaysAgo, fortyDaysAgo);
  fs.utimesSync(oldIndex, fortyDaysAgo, fortyDaysAgo);

  const cfg: ContextManagementConfig = {
    ...CONFIG,
    omissionRetentionDays: 30,
    omissionMaxBytes: null,
    omissionMaxPayloads: null,
  };
  const { hook, runtime } = setupRetentionHook(cfg);
  await hook(fakeEvent(readCall(), CALL_ROLES));

  expect(fs.existsSync(oldPath)).toBe(false);
  expect(fs.existsSync(oldIndex)).toBe(true);
  const mappings = await listOmissions(`${STATE}/omitted`, SESSION);
  expect(mappings.ok && mappings.value.length).toBe(1);
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-001`)).toBe(true);
  const firstGlobal = runtime.lastGlobalOmissionSweepAt;
  expect(firstGlobal).not.toBeNull();

  await storeOmission(`${STATE}/omitted`, "ses_second_expired", [
    { key: "k1", content: "second expired" },
  ]);
  const secondOld = `${STATE}/omitted/ses_second_expired/omitted-001`;
  fs.utimesSync(secondOld, fortyDaysAgo, fortyDaysAgo);
  fs.utimesSync(`${STATE}/omitted/ses_second_expired/index.jsonl`, fortyDaysAgo, fortyDaysAgo);
  await hook(fakeEvent(readCall(), CALL_ROLES));
  expect(runtime.lastGlobalOmissionSweepAt).toBe(firstGlobal);
  expect(fs.existsSync(secondOld)).toBe(true);

  runtime.lastGlobalOmissionSweepAt = (firstGlobal ?? 0) - 25 * 60 * 60 * 1000;
  await hook(fakeEvent(readCall(), CALL_ROLES));
  expect(fs.existsSync(secondOld)).toBe(false);
});

test("generation superseded during storeOmissions never runs sweeps or touches shared throttle stamps", async () => {
  await storeOmission(`${STATE}/omitted`, SESSION, "toolu_keep:output", BIG_OUTPUT);
  const cfg: ContextManagementConfig = {
    ...CONFIG,
    omissionMaxBytes: 100,
    omissionMaxPayloads: 1,
    omissionRetentionDays: 1,
  };
  const { context, sessionHook } = contextHookFake(100000);
  const runtime = createContextRuntime();
  let checks = 0;
  registerContextHook(
    context,
    {
      config: cfg,
      stateDirectory: STATE,
      isBrainAvailable: () => true,
      isShapingActive: () => false,
      isCurrent: () => {
        checks += 1;
        // With shaping off: entry check (call 1) passes; post-store check (call 2) sees superseded generation.
        return checks === 1;
      },
      reportReceiptFailure: () => undefined,
      requestCompaction: () => undefined,
    },
    runtime,
  );
  const hook = sessionHook.mock.calls[0]?.[1] as (event: unknown) => Promise<void>;

  await hook(fakeEvent(readCall(), CALL_ROLES));
  // storeOmissions completed (2 rows), but retention was skipped before sweeping:
  // pre-seeded omitted-001 (unprotected by freshIds, byte cap 100) survives on disk
  // and no shared throttle stamps were burned.
  const mappings = await listOmissions(`${STATE}/omitted`, SESSION);
  expect(mappings.ok && mappings.value.length).toBe(2);
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-001`)).toBe(true);
  expect(fs.existsSync(`${STATE}/omitted/${SESSION}/omitted-002`)).toBe(true);
  expect(runtime.lastGlobalOmissionSweepAt).toBeNull();
  expect(sessionRuntime(runtime, SESSION).lastOmissionFullSweepAt).toBeNull();
});
