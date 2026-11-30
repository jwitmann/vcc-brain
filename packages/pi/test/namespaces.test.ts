import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";

import operatorPi from "../src/index.ts";
import { VCC_BRAIN_COMMAND_NAMES } from "../src/commands.ts";

// pi-tuck surface verified against pi-tuck 1.11.1
// (~/.pi/agent/npm/node_modules/pi-tuck: index.ts plus src/compaction.ts).
// pi-tuck owns deterministic compaction through the `tuck` and
// `tuck-incident` commands and request-lifecycle events; it registers no
// `context` handler, and its budget hooks account for host context-hook
// messages through its `hostMessages` option. VCC Brain must never grow a
// competing compactor: preamble injection plus outputs-only trim via
// `context`, three setup commands, the `vcc-brain-read_omitted` recovery
// tool, and the `__operator` status slot only.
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

function captureRegistrations(): {
  readonly events: string[];
  readonly commands: string[];
  readonly tools: string[];
} {
  const handlers = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const tools = new Map<string, unknown>();
  operatorPi({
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

test("registers only preamble, lifecycle, and setup surfaces", () => {
  const { events, commands, tools } = captureRegistrations();
  expect(events.sort()).toEqual(["context", "session_shutdown", "session_start"]);
  expect(commands.sort()).toEqual([...VCC_BRAIN_COMMAND_NAMES].sort());
  expect(tools).toEqual(["vcc-brain-read_omitted", "vcc-brain-recall", "vcc-brain-search"]);
});

test("claims no pi-tuck command or compaction event namespace", () => {
  const { events, commands, tools } = captureRegistrations();
  for (const name of PI_TUCK_COMMANDS) {
    expect(commands).not.toContain(name);
    expect(tools).not.toContain(name);
  }
  for (const name of PI_TUCK_EVENTS) expect(events).not.toContain(name);
});
