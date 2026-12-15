import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  CHECKPOINT_CLOSE_TAG,
  CHECKPOINT_OPEN_TAG,
} from "@jwitmann/vcc-brain-core/context/compiler";
import { storeOmission } from "@jwitmann/vcc-brain-core/context/store";

import {
  appendPiCheckpointMapping,
  branchCheckpointSummaries,
  buildPiCheckpointMapping,
  buildPiRecallSpace,
  hasUnmappedVccCheckpoint,
  readPiCheckpointStore,
  type PiCheckpointStore,
} from "../src/checkpoint-map.ts";
import { registerPiContextManagement, piStateRoots } from "../src/context-handler.ts";
import { toPiCompactionNodes, toPiSourcedNodes } from "../src/compaction-compiler.ts";
import {
  cleanPiMessage,
  recallFromPlacedPiSnapshot,
  resolvePiPlacedSelections,
  searchPlacedPiSnapshot,
  toPlacedPiSnapshotEvents,
} from "../src/recall-snapshot.ts";

function userMessage(text: string) {
  return { role: "user", content: text, timestamp: 1 };
}

function assistantMessage(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: 2 };
}

function messageEntry(id: string, message: unknown) {
  return { type: "message", id, parentId: null, timestamp: 1, message };
}

function compactionEntry(id: string, summary: string, firstKeptEntryId: string) {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: 2,
    summary,
    firstKeptEntryId,
    tokensBefore: 9000,
  };
}

function framedSummary(body: string): string {
  return [
    "[vcc-compaction test: 2 messages -> 2 entries]",
    body,
    CHECKPOINT_OPEN_TAG,
    CHECKPOINT_CLOSE_TAG,
  ].join("\n");
}

describe("toPiSourcedNodes", () => {
  test("raw and cleaned spellings assign identical seqs", () => {
    // The mapping walk filters raw AgentMessages while recall replays
    // cleaned messages; both spellings must project identically or every
    // pointer after a divergence shifts. Same logical transcript, both
    // spellings, one seq rule.
    const raw = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        content: [{ type: "text", text: "file bytes" }],
        isError: false,
      },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] },
    ];
    const cleaned = raw.map(message => cleanPiMessage(message)).filter(message => message !== null);
    const rawSeqs = toPiSourcedNodes(
      raw.map((message, messageIndex) => ({ entryId: "e", messageIndex, message })),
    ).map(item => item.seq);
    const cleanedSeqs = toPiSourcedNodes(
      cleaned.map((message, messageIndex) => ({ entryId: "e", messageIndex, message })),
    ).map(item => item.seq);
    // Reasoning-only input consumes a seq at node level in both spellings
    // (region entry filtering happens later, in the compiler config).
    expect(rawSeqs).toEqual([1, 2, 3, 4]);
    expect(cleanedSeqs).toEqual(rawSeqs);
  });

  test("empty messages drop out of both spellings identically", () => {
    const raw = [
      { role: "user", content: "" },
      { role: "user", content: "kept" },
      { role: "assistant", content: [{ type: "text", text: "" }] },
    ];
    const cleaned = raw.map(message => cleanPiMessage(message)).filter(message => message !== null);
    const rawSeqs = toPiSourcedNodes(
      raw.map((message, messageIndex) => ({ entryId: "e", messageIndex, message })),
    ).map(item => item.seq);
    const cleanedSeqs = toPiSourcedNodes(
      cleaned.map((message, messageIndex) => ({ entryId: "e", messageIndex, message })),
    ).map(item => item.seq);
    // The empty user text and the empty assistant text consume no seq in
    // either spelling; only the kept message is addressable.
    expect(rawSeqs).toEqual([1]);
    expect(cleanedSeqs).toEqual(rawSeqs);
  });

  test("assigns the same seqs as toPiCompactionNodes, skips consuming none", () => {
    const messages = [
      { role: "user", content: "" },
      { role: "user", content: "kept" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
    ];
    const plain = toPiCompactionNodes(messages).map(node => node.seq);
    const sourced = toPiSourcedNodes(
      messages.map((message, messageIndex) => ({
        entryId: `e${messageIndex}`,
        messageIndex,
        message,
      })),
    );
    expect(sourced.map(item => item.seq)).toEqual(plain);
    expect(sourced.map(item => item.entryId)).toEqual(["e1", "e2"]);
    // Skipped messages consume no seq but keep their input position.
    expect(sourced.map(item => item.messageIndex)).toEqual([1, 2]);
  });
});

describe("buildPiCheckpointMapping", () => {
  const u1 = userMessage("original question");
  const a1 = assistantMessage("original answer");
  const kept = userMessage("kept tail");

  function preparation(extra: Record<string, unknown>) {
    return {
      firstKeptEntryId: "kept",
      messagesToSummarize: [u1, a1],
      turnPrefixMessages: [],
      previousSummary: undefined,
      ...extra,
    };
  }

  function branch() {
    return [messageEntry("m1", u1), messageEntry("m2", a1), messageEntry("kept", kept)];
  }

  test("maps the summarized range to entry ids with stable seqs", () => {
    const mapping = buildPiCheckpointMapping(branch(), preparation({}), 1, "summary", "t0");
    expect(mapping?.entries).toEqual([
      { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      { seq: 2, entryId: "m2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
    ]);
    expect(mapping?.ordinal).toBe(1);
    expect(mapping?.firstKeptEntryId).toBe("kept");
  });

  test("split-turn prefix rides with the range in compiled order", () => {
    const prefix = userMessage("keep going");
    const splitBranch = [
      messageEntry("m1", u1),
      messageEntry("turn", prefix),
      messageEntry("kept", kept),
    ];
    const mapping = buildPiCheckpointMapping(
      splitBranch,
      preparation({ messagesToSummarize: [u1], turnPrefixMessages: [prefix] }),
      1,
      "summary",
      "t0",
    );
    expect(mapping?.entries.map(entry => entry.seq)).toEqual([1, 2]);
    expect(mapping?.entries.map(entry => entry.entryId)).toEqual(["m1", "turn"]);
  });

  test("a previous summary becomes the seq-1 marker with shifted seqs", () => {
    const mapping = buildPiCheckpointMapping(
      [compactionEntry("c0", "old summary", "m1"), ...branch()],
      preparation({ previousSummary: "old summary" }),
      2,
      "summary",
      "t0",
    );
    expect(mapping?.entries).toEqual([
      { seq: 1, entryId: "c0", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: true },
      { seq: 2, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      { seq: 3, entryId: "m2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
    ]);
  });

  test("rejects a diverged branch instead of installing a wrong mapping", () => {
    expect(
      buildPiCheckpointMapping(branch(), preparation({ messagesToSummarize: [u1] }), 1, "s", "t0"),
    ).toBeNull();
    expect(
      buildPiCheckpointMapping(
        branch(),
        preparation({ messagesToSummarize: [userMessage("different object")] }),
        1,
        "s",
        "t0",
      ),
    ).toBeNull();
    expect(
      buildPiCheckpointMapping(
        branch(),
        preparation({ firstKeptEntryId: "missing" }),
        1,
        "s",
        "t0",
      ),
    ).toBeNull();
    expect(
      buildPiCheckpointMapping(branch(), preparation({ previousSummary: "unseen" }), 1, "s", "t0"),
    ).toBeNull();
  });
});

describe("checkpoint store persistence", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-checkpoint-map-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("missing reads as null", async () => {
    expect(await readPiCheckpointStore(dir, "nope")).toBeNull();
  });

  test("append assigns ordinals and round-trips", async () => {
    const first = await appendPiCheckpointMapping(dir, "s1", {
      ordinal: 1,
      createdAt: "t0",
      firstKeptEntryId: "kept",
      summary: "first",
      entries: [
        { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      ],
    });
    expect(first?.ordinal).toBe(1);
    const second = await appendPiCheckpointMapping(dir, "s1", {
      ordinal: 2,
      createdAt: "t1",
      firstKeptEntryId: "kept2",
      summary: "second",
      entries: [],
    });
    expect(second?.ordinal).toBe(2);
    const store = await readPiCheckpointStore(dir, "s1");
    expect(store?.mappings.map(mapping => mapping.ordinal)).toEqual([1, 2]);
  });
});

describe("buildPiRecallSpace", () => {
  const u1 = userMessage("original question");
  const a1 = assistantMessage("original answer");
  const kept = userMessage("kept tail");

  function managerFor(branch: unknown[]) {
    const byId = new Map<string, unknown>();
    for (const entry of branch) {
      if (typeof entry === "object" && entry !== null && "id" in entry) {
        byId.set(String((entry as { readonly id: unknown }).id), entry);
      }
    }
    return {
      getBranch: () => branch,
      getEntry: (id: string) => byId.get(id),
    };
  }

  function storeFor(
    entries: PiCheckpointStore["mappings"][number]["entries"],
    firstKeptEntryId: string,
  ): PiCheckpointStore {
    return {
      version: 1,
      mappings: [{ ordinal: 1, createdAt: "t0", firstKeptEntryId, summary: "s", entries }],
    };
  }

  test("pre-cut branch walk assigns seqs the first checkpoint will name", () => {
    const branch = [messageEntry("m1", u1), messageEntry("m2", a1)];
    const space = buildPiRecallSpace(managerFor(branch), null);
    expect(space.map(item => item.seq)).toEqual([1, 2]);
    expect(space.map(item => item.cleaned.role)).toEqual(["user", "assistant"]);
  });

  test("post-cut recall resolves checkpoint pointers to exact originals", () => {
    const summary = framedSummary("checkpoint body");
    const branch = [
      messageEntry("m1", u1),
      messageEntry("m2", a1),
      compactionEntry("c1", summary, "kept"),
      messageEntry("kept", kept),
    ];
    const store = storeFor(
      [
        { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
        { seq: 2, entryId: "m2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      ],
      "kept",
    );
    const space = buildPiRecallSpace(managerFor(branch), store);
    // Mapping seqs, then the live tail; checkpoint texts are not seq events.
    expect(space.map(item => item.seq)).toEqual([1, 2, 3]);
    expect(space.every(item => item.checkpoint === false)).toBe(true);
    const events = toPlacedPiSnapshotEvents(space);
    const at = (seq: number) => events.find(event => event.seq === seq);
    expect(at(1)?.data.message).toMatchObject({ role: "user" });
    expect(at(2)?.data.message).toMatchObject({ role: "assistant" });
    expect(at(3)?.data.message).toMatchObject({ role: "user" });
  });

  test("seq-2 recall after the cut restores the original answer, not the tail", () => {
    const summary = framedSummary("checkpoint body");
    const branch = [
      messageEntry("m1", u1),
      messageEntry("m2", a1),
      compactionEntry("c1", summary, "kept"),
      messageEntry("kept", kept),
    ];
    const store = storeFor(
      [
        { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
        { seq: 2, entryId: "m2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
      ],
      "kept",
    );
    const space = buildPiRecallSpace(managerFor(branch), store);
    const resolved = resolvePiPlacedSelections(space, "seq", "2");
    expect(resolved.errors).toEqual([]);
    const recalled = recallFromPlacedPiSnapshot(space, resolved.selections, null, null);
    expect(recalled.text).toContain("original answer");
    expect(recalled.text).not.toContain("kept tail");
  });

  test("dropped entries leave honest gaps instead of shifting neighbors", () => {
    const branch = [
      messageEntry("m1", u1),
      compactionEntry("c1", framedSummary("body"), "kept"),
      messageEntry("kept", kept),
    ];
    const store = storeFor(
      [
        { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
        {
          seq: 2,
          entryId: "vanished",
          messageIndex: 0,
          entryMessageCount: 1,
          prevCheckpoint: false,
        },
      ],
      "kept",
    );
    const space = buildPiRecallSpace(managerFor(branch), store);
    // Vanished seq 2 leaves a gap; the tail continues at its mapped seq.
    expect(space.map(item => item.seq)).toEqual([1, 3]);
    const resolved = resolvePiPlacedSelections(space, "seq", "1-3");
    expect(resolved.errors).toEqual([]);
    const recalled = recallFromPlacedPiSnapshot(space, resolved.selections, null, null);
    expect(recalled.missing).toBe(1);
    expect(recalled.text).toContain("original question");
    expect(recalled.text).toContain("kept tail");
    expect(recalled.text).toContain("not found");
  });

  test("a branch without the mapped cut falls back to the pure walk", () => {
    const branch = [messageEntry("m1", u1), messageEntry("m2", a1)];
    const store = storeFor(
      [{ seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false }],
      "kept-gone",
    );
    const space = buildPiRecallSpace(managerFor(branch), store);
    expect(toPlacedPiSnapshotEvents(space).map(event => event.seq)).toEqual([1, 2]);
  });

  test("search finds hits with seq pointers recall can restore", () => {
    const branch = [messageEntry("m1", u1), messageEntry("m2", a1)];
    const space = buildPiRecallSpace(managerFor(branch), null);
    const found = searchPlacedPiSnapshot(space, "question", null, null);
    expect(found.totalMatches).toBeGreaterThan(0);
    expect(found.text).toContain("(seq ");
  });
});

describe("checkpoint ordinals and the unmapped-cut guard", () => {
  test("branchCheckpointSummaries lists landed summaries oldest-first", () => {
    const branch = [
      messageEntry("m1", userMessage("q")),
      compactionEntry("c1", framedSummary("first body"), "k1"),
      compactionEntry("c2", framedSummary("second body"), "k2"),
    ];
    expect(branchCheckpointSummaries(branch)).toHaveLength(2);
    expect(branchCheckpointSummaries(branch)[0]).toContain("first body");
  });

  test("hasUnmappedVccCheckpoint fires only for uncovered verbatim cuts", () => {
    const summary = framedSummary("body");
    const branch = [messageEntry("m1", userMessage("q")), compactionEntry("c1", summary, "k")];
    expect(hasUnmappedVccCheckpoint(branch, null)).toBe(true);
    expect(
      hasUnmappedVccCheckpoint(branch, {
        version: 1,
        mappings: [{ ordinal: 1, createdAt: "t", firstKeptEntryId: "k", summary, entries: [] }],
      }),
    ).toBe(false);
    const shaped = [messageEntry("m1", userMessage("q")), compactionEntry("c1", "prose", "k")];
    expect(hasUnmappedVccCheckpoint(shaped, null)).toBe(false);
  });
});

type RegisteredTool = {
  execute: (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ readonly content: readonly { readonly text: string | undefined }[] }>;
};

function captureTools(): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  registerPiContextManagement({
    registerTool: (definition: { readonly name: string }) => {
      tools.set(definition.name, definition as unknown as RegisteredTool);
    },
  } as never);
  return tools;
}

function recallTool(): RegisteredTool {
  const tool = captureTools().get("vcc-brain-recall");
  if (tool === undefined) throw new Error("vcc-brain-recall not registered");
  return tool;
}

describe("tool registration", () => {
  function registeredTools(): string[] {
    return [...captureTools().keys()];
  }

  test("registers recall and search alongside read_omitted", () => {
    expect(registeredTools()).toEqual([
      "vcc-brain-read_omitted",
      "vcc-brain-recall",
      "vcc-brain-search",
    ]);
  });
});

describe("recall tool wiring", () => {
  test("vcc-brain-recall resolves post-cut seqs through the session record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-recall-"));
    try {
      const u1 = userMessage("original question");
      const a1 = assistantMessage("original answer");
      const summary = framedSummary("checkpoint body");
      const branch = [
        messageEntry("m1", u1),
        messageEntry("m2", a1),
        compactionEntry("c1", summary, "kept"),
        messageEntry("kept", userMessage("kept tail")),
      ];
      await appendPiCheckpointMapping(dir, "tool-session", {
        ordinal: 1,
        createdAt: "t0",
        firstKeptEntryId: "kept",
        summary,
        entries: [
          { seq: 1, entryId: "m1", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
          { seq: 2, entryId: "m2", messageIndex: 0, entryMessageCount: 1, prevCheckpoint: false },
        ],
      });
      const recall = recallTool();
      const byId = new Map(branch.map(entry => [entry.id, entry]));
      const done = await recall.execute("t", { type: "seq", id: "2" }, null, null, {
        sessionManager: {
          getSessionId: () => "tool-session",
          getSessionDir: () => dir,
          getBranch: () => branch,
          getEntry: (id: string) => byId.get(id),
        },
      });
      expect(done.content[0]?.text).toContain("original answer");
      expect(done.content[0]?.text).not.toContain("kept tail");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("vcc-brain-recall resolves checkpoint ordinals off the branch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-recall-"));
    try {
      const branch = [
        messageEntry("m1", userMessage("q")),
        compactionEntry("c1", framedSummary("first body"), "k"),
      ];
      const recall = recallTool();
      const byId = new Map(branch.map(entry => [entry.id, entry]));
      const done = await recall.execute("t", { type: "checkpoint", id: "1" }, null, null, {
        sessionManager: {
          getSessionId: () => "tool-session",
          getSessionDir: () => dir,
          getBranch: () => branch,
          getEntry: (id: string) => byId.get(id),
        },
      });
      expect(done.content[0]?.text).toContain("first body");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("seq recall refuses when a verbatim cut lost its mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-recall-"));
    try {
      const branch = [
        messageEntry("m1", userMessage("q")),
        compactionEntry("c1", framedSummary("orphaned body"), "k"),
      ];
      const recall = recallTool();
      const byId = new Map(branch.map(entry => [entry.id, entry]));
      const done = await recall.execute("t", { type: "seq", id: "1" }, null, null, {
        sessionManager: {
          getSessionId: () => "tool-session",
          getSessionDir: () => dir,
          getBranch: () => branch,
          getEntry: (id: string) => byId.get(id),
        },
      });
      expect(done.content[0]?.text).toContain("without its seq mapping");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// Every Pi tool output re-enters a turn, and turns leave the machine: the
// restored text must be masked while the recall structure stays intact.
describe("tool output redaction", () => {
  const SECRET = `ghp_${"e".repeat(36)}`;

  function sessionContext(dir: string, branch: readonly unknown[]) {
    const byId = new Map((branch as readonly { readonly id: string }[]).map(e => [e.id, e]));
    return {
      sessionManager: {
        getSessionId: () => "tool-session",
        getSessionDir: () => dir,
        getBranch: () => branch,
        getEntry: (id: string) => byId.get(id),
      },
    };
  }

  test("seq recall masks secrets and keeps the seq structure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-redact-"));
    try {
      const branch = [messageEntry("m1", userMessage(`deploy with token ${SECRET} now`))];
      const recall = recallTool();
      const done = await recall.execute(
        "t",
        { type: "seq", id: "1" },
        null,
        null,
        sessionContext(dir, branch),
      );
      const text = done.content[0]?.text ?? "";
      expect(text).toContain("deploy with");
      expect(text).toContain("[seq 1:");
      expect(text).not.toContain(SECRET);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("checkpoint recall masks the summary body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-redact-"));
    try {
      const branch = [
        messageEntry("m1", userMessage("q")),
        compactionEntry("c1", framedSummary(`checkpoint AWS_KEY="AKIAIOSFODNN7EXAMPLE"`), "k"),
      ];
      const recall = recallTool();
      const done = await recall.execute(
        "t",
        { type: "checkpoint", id: "1" },
        null,
        null,
        sessionContext(dir, branch),
      );
      const text = done.content[0]?.text ?? "";
      expect(text).toContain("checkpoint");
      expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("read_omitted masks the restored payload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-tool-redact-"));
    try {
      const { omittedRoot } = piStateRoots(dir);
      await storeOmission(omittedRoot, "tool-session", "toolu_1:output", `token ${SECRET} rotated`);
      const readOmitted = captureTools().get("vcc-brain-read_omitted") as RegisteredTool;
      const done = await readOmitted.execute(
        "t",
        { contentID: "omitted-001" },
        null,
        null,
        sessionContext(dir, []),
      );
      const text = done.content[0]?.text ?? "";
      expect(text).toContain("rotated");
      expect(text).not.toContain(SECRET);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
