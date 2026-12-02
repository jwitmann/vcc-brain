import { defineConfig } from "vitest/config";

// The recall-cross sqlite tests are fsync-heavy: on rotating disks their
// latency explodes under full parallel load (dozens of workers fsyncing
// tiny index databases serializes on the journal), stalling the suite and
// flaking past timeouts. They run in a capped project while everything
// else keeps full parallelism.
const RECALL_SQLITE_TESTS = ["packages/helper/test/recall-cross-*.test.ts"];

const SHARED_EXCLUDE = ["reference/**", "**/node_modules/**", "**/dist/**"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "packages/*/src/**/*.test.ts",
            "packages/*/test/**/*.test.ts",
            "scripts/**/*.test.ts",
          ],
          exclude: [...RECALL_SQLITE_TESTS, ...SHARED_EXCLUDE],
        },
      },
      {
        test: {
          name: "recall-sqlite",
          include: RECALL_SQLITE_TESTS,
          exclude: SHARED_EXCLUDE,
          poolOptions: { forks: { maxForks: 2 } },
        },
      },
    ],
    passWithNoTests: true,
  },
});
