import { loadMemorySnapshot } from "@jwitmann/vcc-brain-core/memory/load";
import { resolveBrainRoots } from "@jwitmann/vcc-brain-core/memory/roots";
import { renderAnchorResumeSection } from "@jwitmann/vcc-brain-core/context/anchor";
import { renderPreamble, type RenderedPreamble } from "@jwitmann/vcc-brain-core/preamble";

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
  readonly cache: Map<string, Promise<Result<RenderedPreamble, PreambleError>>>;
};

export async function loadPreamble(
  options: LoadPreambleOptions,
): Promise<Result<RenderedPreamble, PreambleError>> {
  const cached = options.cache.get(options.sessionID);
  if (cached !== undefined) return cached;

  const pending = readPreamble(
    options.projectDirectory,
    options.homeDirectory,
    options.stateDirectory,
    options.sessionID,
  );
  options.cache.set(options.sessionID, pending);
  return pending;
}

async function readPreamble(
  projectDirectory: string,
  homeDirectory: string,
  stateDirectory: string,
  sessionID: string,
): Promise<Result<RenderedPreamble, PreambleError>> {
  try {
    const snapshotPromise = loadMemorySnapshot(projectDirectory, homeDirectory, true);
    const roots = await resolveBrainRoots(projectDirectory, homeDirectory);
    const rendered = renderPreamble(await snapshotPromise, {
      shared: roots.sharedDisplay,
      private: roots.privateDisplay,
      user: roots.userDisplay,
      legacyIgnored: {
        private: roots.privateLegacyAlsoExists,
        shared: roots.sharedLegacyAlsoExists,
        user: roots.userLegacyAlsoExists,
      },
    });
    // Anchor resume: a record for this session means a compaction cut
    // through live task state. Name the plan files so the resumed session
    // re-reads them before acting, per the preamble resume tenet. Null
    // (no record, torn file, session mismatch) renders exactly as before.
    const anchor = await loadSessionAnchor(stateDirectory, sessionID);
    if (anchor === null || !rendered.loaded) {
      return success(rendered);
    }
    return success({
      ...rendered,
      content: `${rendered.content}\n${renderAnchorResumeSection(anchor)}`,
    });
  } catch (cause) {
    return failure({ message: "VCC Brain failed to create the session preamble.", cause });
  }
}
