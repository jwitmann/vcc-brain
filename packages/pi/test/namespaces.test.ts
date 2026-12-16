import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";

import operatorPi from "../src/index.ts";
import { VCC_BRAIN_COMMAND_NAMES } from "../src/commands.ts";

// pi-tuck surface verified against installed pi-tuck 1.19.9
// (~/.pi/agent/npm/node_modules/pi-tuck: index.ts plus src/compaction.ts,
// src/history-tools.ts, src/footer.ts; byte-identical src to the ~/pi-tuck
// clone at 1.19.9).
// pi-tuck owns deterministic compaction through the `tuck` and
// `tuck-incident` commands, `session_before_compact` cancel/override, and
// request-lifecycle events; it also handles `context`, but Pi chains
// same-event `context` handlers (each sees the previous output) and
// pi-tuck's transform passes foreign messages through (`projectedMessages`
// rewrites only `compactionSummary`, `asSent` only clipped toolResults),
// so sharing the seam with preamble prepending composes instead of
// clobbering. Its `hostMessages` budget option stays code-only with no
// settings-file equivalent, so its trigger math undercounts the request by
// the preamble size (marginally late cuts, no adapter change). VCC Brain
// must never fight it for a last-wins seam: the `session_before_compact`
// override fires only when pi-tuck is absent (detected via its
// `pi-tuck.json`), never cancels, and defers silently when pi-tuck is
// installed. Preamble injection plus outputs-only trim via `context`,
// three setup commands, the
// `vcc-brain-read_omitted`/`recall`/`search` recovery tools, verbatim or
// observation-only `session_compact` receipts, and the `__operator` status
// slot only. Sharing `session_compact` (both observe, void return),
// `session_compact_failed` (both observe), `turn_end` (our trigger handler
// returns no `entries`, so pi-tuck's boundary drafts win untouched), and
// `session_before_compact` (last-wins, but our override stays holstered
// beside pi-tuck) is coexistence, not collision.
//
// Scope: registration-namespace non-collision only. Chaining order and
// prepend idempotency across cuts need a live-Pi probe with a logged-in
// provider, which this repo cannot run headless.
const PI_TUCK_COMMANDS = ["tuck", "tuck-incident"] as const;
const PI_TUCK_EVENTS = [
  "before_provider_request",
  "agent_start",
  "agent_settled",
  "message_start",
  "message_end",
  "model_select",
  "session_compact",
] as const;

let home = "";

afterEach(() => {
  if (home !== "") rmSync(home, { recursive: true, force: true });
  home = "";
  vi.unstubAllEnvs();
});

async function captureRegistrations(): Promise<{
  readonly events: string[];
  readonly commands: string[];
  readonly tools: string[];
}> {
  // Hermetic HOME: the extension reads settings from the home directory.
  home = mkdtempSync(join(tmpdir(), "pi-namespaces-home-"));
  vi.stubEnv("HOME", home);
  const handlers = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const tools = new Map<string, unknown>();
  await operatorPi({
    on: (event: string, handler: unknown) => handlers.set(event, handler),
    registerCommand: (name: string, command: unknown) => commands.set(name, command),
    registerTool: (tool: { readonly name: string }) => tools.set(tool.name, tool),
    sendUserMessage: vi.fn(),
  } as unknown as ExtensionAPI);
  return {
    events: [...handlers.keys()],
    commands: [...commands.keys()],
    tools: [...tools.keys()],
  };
}

test("registers only preamble, lifecycle, and setup surfaces", async () => {
  const { events, commands, tools } = await captureRegistrations();
  expect(events.sort()).toEqual([
    "agent_end",
    "context",
    "session_before_compact",
    "session_compact",
    "session_compact_failed",
    "session_shutdown",
    "session_start",
    "turn_end",
  ]);
  expect(commands.sort()).toEqual([...VCC_BRAIN_COMMAND_NAMES].sort());
  expect(tools).toEqual([
    "vcc-brain-read_omitted",
    "vcc-brain-recall",
    "vcc-brain-search",
    "vcc-brain-search-sessions",
    "vcc-brain-recall-session",
  ]);
});

test("claims no pi-tuck command or compaction-decision namespace", async () => {
  const { events, commands, tools } = await captureRegistrations();
  for (const name of PI_TUCK_COMMANDS) {
    expect(commands).not.toContain(name);
    expect(tools).not.toContain(name);
  }
  // session_compact is shared observation (receipts); session_before_compact
  // is shared override-only: VCC Brain never cancels there and defers to
  // pi-tuck when it is installed (see compaction-shaping pi-tuck deferral).
  for (const name of PI_TUCK_EVENTS) {
    if (name === "session_compact") continue;
    expect(events).not.toContain(name);
  }
});
