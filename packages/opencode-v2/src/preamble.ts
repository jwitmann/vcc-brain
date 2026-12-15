import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderAnchorResumeSection } from "@jwitmann/vcc-brain-core/context/anchor";
import { renderPreamble, type RenderedPreamble } from "@jwitmann/vcc-brain-core/preamble";
import { isScrubFailure, scrubText } from "@jwitmann/vcc-brain-core/redact";
import {
  redactConfigHash,
  resolveRedactPolicy,
  type RedactPolicy,
} from "@jwitmann/vcc-brain-core/redact/policy";

import { loadSessionAnchor } from "./anchor.ts";
import { failure, type Result, success } from "./utils.ts";

export type PreambleError = {
  readonly message: string;
  readonly cause: unknown;
};

export type LoadPreambleOptions = {
  readonly sessionID: string;
  readonly projectDirectory: string;
  readonly homeDirectory: string;
  readonly stateDirectory: string;
  readonly redactPolicy: RedactPolicy;
  readonly cache: Map<string, Promise<Result<RenderedPreamble, PreambleError>>>;
};

export function preambleCacheKey(sessionID: string, redactPolicy: RedactPolicy): string {
  return `${sessionID}:${redactConfigHash(resolveRedactPolicy(redactPolicy))}`;
}

// Prefix eviction: drops every versioned entry for the session, so a
// redactor upgrade mid-process can never orphan a stale preamble.
export function evictPreambleCache(cache: Map<string, unknown>, sessionID: string): void {
  for (const key of cache.keys()) {
    if (key === sessionID || key.startsWith(`${sessionID}:`)) {
      cache.delete(key);
    }
  }
}

export async function loadPreamble(
  options: LoadPreambleOptions,
): Promise<Result<RenderedPreamble, PreambleError>> {
  // Cache key carries the resolved redaction policy so preset switches,
  // toggles, and allowlist fixes invalidate stale preambles instead of
  // serving them until a restart + mtime bump.
  const cacheKey = preambleCacheKey(options.sessionID, options.redactPolicy);
  const cached = options.cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const pending = readPreamble(
    options.projectDirectory,
    options.homeDirectory,
    options.stateDirectory,
    options.sessionID,
    options.redactPolicy,
  );
  options.cache.set(cacheKey, pending);
  return pending;
}

async function readPreamble(
  projectDirectory: string,
  homeDirectory: string,
  stateDirectory: string,
  sessionID: string,
  redactPolicy: RedactPolicy,
): Promise<Result<RenderedPreamble, PreambleError>> {
  try {
    const snapshotPromise = loadMemorySnapshot(projectDirectory, homeDirectory, true);
    const roots = await resolveBrainRoots(projectDirectory, homeDirectory);
    const rendered = renderPreamble(
      await snapshotPromise,
      {
        shared: roots.sharedDisplay,
        private: roots.privateDisplay,
        user: roots.userDisplay,
        legacyIgnored: {
          private: roots.privateLegacyAlsoExists,
          shared: roots.sharedLegacyAlsoExists,
          user: roots.userLegacyAlsoExists,
        },
      },
      redactPolicy,
    );
    // Anchor resume: a record for this session means a compaction cut
    // through live task state. Name the plan files so the resumed session
    // re-reads them before acting, per the preamble resume tenet. Null
    // (no record, torn file, session mismatch) renders exactly as before.
    // The anchor is operator-staged free text, so it is scrubbed like the
    // preamble itself: a scrub failure fails the render, never leaks.
    const anchor = await loadSessionAnchor(stateDirectory, sessionID);
    if (anchor === null || !rendered.loaded) {
      return success(rendered);
    }
    const anchorScrubbed = scrubText(renderAnchorResumeSection(anchor), redactPolicy);
    if (isScrubFailure(anchorScrubbed)) {
      return failure({
        message: "VCC Brain failed to redact the session anchor.",
        cause: anchorScrubbed.cause,
      });
    }
    return success({
      ...rendered,
      content: `${rendered.content}\n${anchorScrubbed.text}`,
    });
  } catch (cause) {
    return failure({ message: "VCC Brain failed to create the session preamble.", cause });
  }
}
