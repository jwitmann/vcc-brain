// Adapter wiring for the deterministic task anchor (core `anchor.ts`).
// Staging is the supplier API: the task owner (plan command or equivalent)
// records orientation state per session, and the compaction hook consumes
// the entry exactly once into the on-disk record. Resume reads the record
// back through core `anchorGet` at preamble load.

import {
  ANCHOR_VERSION,
  anchorGet,
  anchorSet,
  renderAnchorView,
  type AnchorRecord,
} from "@jwitmann/vcc-brain-core/context/anchor";

import {
  reportReceiptFailureOnce,
  type ContextManagementDeps,
  type ContextRuntime,
  type PendingAnchor,
} from "./runtime.ts";

// Supplier API: stage orientation state for the next compaction of this
// session. Overwrites unconditionally; the latest task truth wins.
export function stageAnchor(
  runtime: ContextRuntime,
  sessionID: string,
  fields: PendingAnchor,
): void {
  runtime.pendingAnchors.set(sessionID, fields);
}

// Consumed once by the compaction hook. Returns the rendered verbatim view
// for the shaping prompt (null when nothing was staged, in which case the
// prompt renders byte-identical to the pre-anchor shape). The on-disk write
// is the mechanism; the view is the accelerator. A failed write resolves
// through the receipt-failure channel, never throws.
export async function consumeStagedAnchor(
  stateDirectory: string,
  runtime: ContextRuntime,
  sessionID: string,
  deps: Pick<ContextManagementDeps, "reportReceiptFailure" | "isCurrent">,
  now: string,
): Promise<string | null> {
  const staged = runtime.pendingAnchors.get(sessionID);
  if (staged === undefined) {
    return null;
  }
  const record: AnchorRecord = {
    version: ANCHOR_VERSION,
    session_id: sessionID,
    task_id: staged.task_id,
    written_at: now,
    plan_paths: staged.plan_paths,
    checklist: staged.checklist,
    working_tree: staged.working_tree,
    mid_through: staged.mid_through,
  };
  const written = await anchorSet(stateDirectory, record);
  if (!written.ok) {
    // Retain the staged entry: a transient I/O failure must not silently
    // drop the anchor. The next compaction retries; the receipt channel
    // carries the warning once.
    reportReceiptFailureOnce(runtime, deps, sessionID, "compact");
    return null;
  }
  runtime.pendingAnchors.delete(sessionID);
  return renderAnchorView(record);
}

// Resume read for preamble load. Null when no anchor exists for the
// session (missing, torn, version-drifted, or session mismatch): the
// caller renders exactly as before.
export async function loadSessionAnchor(
  stateDirectory: string,
  sessionID: string,
): Promise<AnchorRecord | null> {
  const read = await anchorGet(stateDirectory, sessionID);
  if (!read.ok) {
    return null;
  }
  return read.value;
}
