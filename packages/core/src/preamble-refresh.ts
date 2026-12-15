import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { resolveBrainRoots, resolveInstructionsPath } from "./memory/roots.ts";
import { redactConfigHash, resolveRedactPolicy, type RedactPolicy } from "./redact/policy.ts";

import { failure, hasNodeErrorCode, type Result, success } from "./utils.ts";

// Cache-aware preamble refresh: deterministic, local-only. The preamble
// renders a fixed small set of disk files; when those files change
// mid-session the rendered preamble goes stale. Refresh re-renders from
// current disk state, but only when the provider's prompt cache is cold —
// rewriting the request prefix invalidates the cache, so a hot-cache
// refresh burns tokens for nothing. Fingerprint plus cache state, never
// model judgment.

export type FingerprintError = {
  readonly path: string;
  readonly cause: unknown;
};

// Re-rendering below this estimate gains nothing: the preamble itself
// spans a few thousand tokens, so refreshing a smaller context cannot
// pay for its own prefix rewrite.
export const REFRESH_FLOOR_TOKENS = 4000;

// Every disk file the preamble renders: per-partition vcc-brain.md
// instructions and catalog.md maps (shared, user, private), plus the user
// observations.md subordinate surface, plus every index/*.md at any depth (shared and private listings use paths plus
// frontmatter; only the main index.md inlines full content). Static
// framework guidance and tenets are code constants. Canonical form:
// sorted `path:mtimeMs` lines, `path:missing` for an absent index root.
// Comparison is plain string equality.
export async function fingerprintPreamble(
  projectDirectory: string,
  homeDirectory: string,
  // Required-with-null: a caller that renders under a policy and
  // fingerprints without it produces a fingerprint that never moves when
  // the policy changes, so refresh would keep serving a stale render. State
  // the policy explicitly; `null` means the default (the no-config contract).
  redactPolicy: Partial<RedactPolicy> | null,
): Promise<Result<string, FingerprintError>> {
  const entries: string[] = [
    // Redactor version + resolved-policy hash: upgrades, preset switches,
    // toggles, and allowlist fixes move the fingerprint so refresh
    // re-renders instead of serving a stale cached preamble.
    `redact:${redactConfigHash(resolveRedactPolicy(redactPolicy))}`,
  ];
  const roots = await resolveBrainRoots(projectDirectory, homeDirectory);
  const sharedRoot = roots.sharedRoot;
  const privateRoot = roots.privateRoot;
  const userRoot = roots.userRoot;

  for (const root of [sharedRoot, privateRoot]) {
    for (const file of [await resolveInstructionsPath(root), join(root, "catalog.md")]) {
      const entry = await fingerprintFile(file);
      if (!entry.ok) {
        return entry;
      }
      entries.push(entry.value);
    }
  }

  for (const file of [
    await resolveInstructionsPath(userRoot),
    join(userRoot, "catalog.md"),
    join(userRoot, "observations.md"),
  ]) {
    const entry = await fingerprintFile(file);
    if (!entry.ok) {
      return entry;
    }
    entries.push(entry.value);
  }

  for (const root of [sharedRoot, privateRoot]) {
    const indexEntries = await fingerprintIndex(join(root, "index"));
    if (!indexEntries.ok) {
      return indexEntries;
    }
    entries.push(...indexEntries.value);
  }

  entries.sort();
  return success(entries.join("\n"));
}

// Cold when no step finished yet (nothing cached) or the latest step
// reports zero cache reads. Provider cache reports are bimodal in
// practice — exactly zero versus tens of thousands — so an exact zero
// is the threshold, not an epsilon.
export function isCacheCold(tokens: { readonly cacheRead: number } | null): boolean {
  return tokens === null || tokens.cacheRead === 0;
}

async function fingerprintFile(path: string): Promise<Result<string, FingerprintError>> {
  try {
    const info = await stat(path);
    return success(`${path}:${info.mtimeMs}`);
  } catch (cause) {
    if (hasNodeErrorCode(cause, "ENOENT")) {
      return success(`${path}:missing`);
    }
    return failure({ path, cause });
  }
}

async function fingerprintIndex(
  indexRoot: string,
): Promise<Result<readonly string[], FingerprintError>> {
  try {
    await stat(indexRoot);
  } catch (cause) {
    if (hasNodeErrorCode(cause, "ENOENT")) {
      return success([`${indexRoot}:missing`]);
    }
    return failure({ path: indexRoot, cause });
  }

  const paths: string[] = [];
  const collected = await collectIndexFiles(indexRoot, paths);
  if (!collected.ok) {
    return collected;
  }
  const entries: string[] = [];
  for (const path of paths) {
    const entry = await fingerprintFile(path);
    if (!entry.ok) {
      return entry;
    }
    entries.push(entry.value);
  }
  return success(entries);
}

async function collectIndexFiles(
  directory: string,
  paths: string[],
): Promise<Result<void, FingerprintError>> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (cause) {
    return failure({ path: directory, cause });
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectIndexFiles(path, paths);
      if (!nested.ok) {
        return nested;
      }
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      paths.push(path);
    }
  }
  return success(undefined);
}
