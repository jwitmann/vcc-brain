import { expect, test } from "vitest";

import {
  detectExternalCompactionProvider,
  findExternalCompactionProvider,
} from "../src/provider-detect.ts";

test("detects foreign recall tools by exact name", () => {
  expect(
    detectExternalCompactionProvider([], [{ name: "vcc-recall", description: "recall" }]),
  ).toMatchObject({ kind: "tool" });
  expect(
    detectExternalCompactionProvider([], [{ name: "vcc-search", description: "search" }]),
  ).toMatchObject({ kind: "tool" });
  expect(
    detectExternalCompactionProvider([], [{ name: "vcc_recall", description: "recall" }]),
  ).toMatchObject({ kind: "tool" });
  expect(
    detectExternalCompactionProvider([], [{ name: "vcc_search", description: "search" }]),
  ).toMatchObject({ kind: "tool" });
});

test("ignores our own tools and unrelated tools", () => {
  expect(
    detectExternalCompactionProvider(
      [],
      [{ name: "vcc-brain-recall" }, { name: "recall-notes" }, { name: "grep" }],
    ),
  ).toBeNull();
});

test("detects engine by plugin id opencode-vcc-compaction under any folder or source", () => {
  // Local checkout on a developer machine happens to sit in a folder named
  // opencode-vcc-port: detection keys on exported plugin id, never folder.
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "opencode-vcc-compaction",
          source: { type: "local", path: "/home/jerome/opencode-vcc-port" },
          state: {},
        },
      ],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "opencode-vcc-compaction",
          source: { type: "local", path: "/tmp/some-random-checkout-name" },
          state: {},
        },
      ],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "opencode-vcc-compaction",
          source: { type: "package", target: "opencode-vcc-compaction@1.1.0" },
          state: {},
        },
      ],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
});

test("detects package source target opencode-vcc-compaction with or without version", () => {
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "package", target: "opencode-vcc-compaction" }, state: {} }],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "package", target: "opencode-vcc-compaction@1.1.0" }, state: {} }],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
});

test("never treats opencode-vcc-port or any local folder path as engine identity", () => {
  // Local folder name (and old mistaken id) is never a supported identifier.
  expect(
    detectExternalCompactionProvider(
      [{ id: "opencode-vcc-port", source: { type: "local", path: "/x" }, state: {} }],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "local", path: "/home/u/opencode-vcc-port" }, state: {} }],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "other",
          source: { type: "local", path: "/home/u/opencode-vcc-port" },
          state: {},
        },
      ],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [
        {
          source: { type: "local", path: "C:\\Users\\jerome\\opencode-vcc-port" },
          state: {},
        },
      ],
      [],
    ),
  ).toBeNull();
  // Path matching is never used: even folders named after the package or cache
  // paths without matching plugin id or package target stay undetected.
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "local", path: "/home/u/opencode-vcc-compaction" }, state: {} }],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "other",
          source: { type: "local", path: "/cache/node_modules/opencode-vcc-compaction/index.ts" },
          state: {},
        },
      ],
      [],
    ),
  ).toBeNull();
  // Loose target prefixes and unrelated ids never match.
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "package", target: "opencode-vcc-compaction-fork" }, state: {} }],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [{ source: { type: "package", target: "opencode-vcc-compaction-backup" }, state: {} }],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [{ id: "other", source: { type: "local", path: "/home/u/other-port" }, state: {} }],
      [],
    ),
  ).toBeNull();
});

test("skips failed plugin entries while still detecting active ones", () => {
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "opencode-vcc-compaction",
          source: { type: "package", target: "opencode-vcc-compaction" },
          state: { status: "failed", error: "boot error" },
        },
      ],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [
        {
          source: { type: "package", target: "opencode-vcc-compaction@2.0.0" },
          state: { status: "failed" },
        },
      ],
      [],
    ),
  ).toBeNull();
  expect(
    detectExternalCompactionProvider(
      [
        {
          id: "opencode-vcc-compaction",
          source: { type: "package", target: "opencode-vcc-compaction" },
          state: { status: "active" },
        },
      ],
      [],
    ),
  ).toMatchObject({ kind: "plugin" });
});

test("findExternalCompactionProvider fails closed without list APIs", async () => {
  expect(await findExternalCompactionProvider({} as never)).toBeNull();
  expect(
    await findExternalCompactionProvider({
      plugin: { list: () => Promise.reject(new Error("down")) },
      tool: { list: () => Promise.resolve([]) },
    } as never),
  ).toBeNull();
});

test("findExternalCompactionProvider detects real plugin id from host listings", async () => {
  const context = {
    plugin: {
      list: () =>
        Promise.resolve({
          location: { directory: "/project" },
          data: [
            {
              id: "opencode-vcc-compaction",
              source: { type: "local", path: "/home/jerome/opencode-vcc-port" },
              state: { status: "active" },
            },
          ],
        }),
    },
    tool: { list: () => Promise.resolve([]) },
  } as never;
  expect(await findExternalCompactionProvider(context)).toMatchObject({ kind: "plugin" });
});

test("findExternalCompactionProvider does not stand down to a failed-only plugin entry", async () => {
  const context = {
    plugin: {
      list: () =>
        Promise.resolve({
          location: { directory: "/project" },
          data: [
            {
              id: "opencode-vcc-compaction",
              source: { type: "package", target: "opencode-vcc-compaction" },
              state: { status: "failed", error: "schema error" },
            },
          ],
        }),
    },
    tool: { list: () => Promise.resolve([]) },
  } as never;
  expect(await findExternalCompactionProvider(context)).toBeNull();
});
