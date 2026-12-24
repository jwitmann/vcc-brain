import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { VCC_BRAIN_COMMAND_NAMES } from "../src/commands.ts";
import operatorPi from "../src/index.ts";

// pi-tuck surface verified against installed pi-tuck 1.19.12
// (`~/.pi/agent/npm/node_modules/pi-tuck/dist/src/compaction.js` and `clip.js`):
// pi-tuck owns the `tuck` and `tuck-incident` commands, the `tuck_recall` tool,
// and `session_before_compact` cancel/override, and also subscribes to
// lifecycle and `context` events.
//
// Non-collision contract after Phase 3B: VCC Brain registers ZERO
// `session_before_compact` handlers in every mode (no local `vcc` override
// exists on Pi at all — never last-wins on the compaction seam). Commands are
// only `VCC_BRAIN_COMMAND_NAMES`, and Brain tools only `vcc-brain-*` names
// (never `tuck`/`tuck-incident`/`tuck_recall`).
//
// Remaining shared events are multi-subscriber seams whose return values are
// ignored by the host or not produced by Brain: `context` (Pi chains `messages`
// arrays — trim replaces only eligible tool-result content and never prepends/
// clobbers pi-tuck cut projections), `context_with_system` (Brain's two-phase-host
// baseline observer on Pi 1.10+ returns `undefined` — `currentMessages` kept —
// and Pi 0.85.x never dispatches it; host `loader.js` `on` stores any event-name
// string so registration is inert on 0.85.x), `message_end` (Brain's live `cache-step`
// observer returns `undefined` — never `{ message }` — so `emitMessageEnd`
// leaves `currentMessage` and persistence untouched even beside pi-tuck's own
// `message_end` handler), `session_compact`/`session_compact_failed`
// (observation only for receipts/backoff, both void), `agent_end` (void
// timestamp record), and `agent_settled` (`AgentSettledEvent` has no result
// field — Brain only evaluates triggers and schedules a `setTimeout` idle
// compaction after the host settles, never competing in the event). `turn_end`
// stays forbidden (Pi's boundary decision seam). Under `pi-tuck` Brain also
// filters only its own `vcc-brain-recall`/`vcc-brain-search` names out of
// `getActiveTools()`, which commutes with pi-tuck's `tuck_recall` filter.
//
// Scope: registration-namespace non-collision only. Chaining order and
// prepend idempotency across cuts need a live-Pi probe with a logged-in
// provider, which this repo cannot run headless.
const PI_TUCK_COMMANDS = ["tuck", "tuck-incident"] as const;
// Pi's `runner.isSessionBeforeEvent` last-wins events plus the cut/payload
// decision hooks pi-tuck uses that Brain deliberately never registers.
const FORBIDDEN_DECISION_EVENTS = [
  "session_before_switch",
  "session_before_fork",
  "session_before_compact",
  "session_before_tree",
  "before_provider_request",
  "turn_end",
  "agent_before_settle",
  "input",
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

test("registers only preamble, observation, lifecycle, and setup surfaces", async () => {
  const { events, commands, tools } = await captureRegistrations();
  expect(events.sort()).toEqual([
    "agent_end",
    "agent_settled",
    "context",
    "context_with_system",
    "message_end",
    "session_compact",
    "session_compact_failed",
    "session_shutdown",
    "session_start",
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
  expect(tools).not.toContain("tuck_recall");
  // Never touch last-wins `session_before_*`, provider payload, or run-end cut seams.
  for (const name of FORBIDDEN_DECISION_EVENTS) {
    expect(events).not.toContain(name);
  }
  // Shared hooks Brain does register (context, context_with_system, message_end, session_compact,
  // session_compact_failed, agent_end, agent_settled, session_start,
  // session_shutdown) are all non-last-wins multi-subscriber events and are
  // pinned exhaustively by the exact list assertion above.
});
