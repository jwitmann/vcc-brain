import type { Context, SlotClaim } from "@opencode/plugin/tui/context";
import { expect, test, vi } from "vitest";

import VccBrainTuiPlugin, { statusLabel } from "../src/tui.tsx";

const { effects } = vi.hoisted(() => ({ effects: [] as Array<() => void> }));
vi.mock("solid-js", async importOriginal => ({
  ...(await importOriginal<typeof import("solid-js")>()),
  createEffect: (effect: () => void) => effects.push(effect),
}));
vi.mock("@opentui/solid/jsx-runtime", () => ({
  jsx: (type: unknown, props: unknown) => ({ type, props }),
  jsxs: (type: unknown, props: unknown) => ({ type, props }),
}));
vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: unknown, props: unknown) => ({ type, props }),
}));

test("queries server status and registers parity slots", async () => {
  const claims: SlotClaim[] = [];
  const status = vi.fn(() =>
    Promise.resolve({
      detail: "v1.2.3",
      user: "loaded",
      private: "loaded",
      shared: "uninitialized",
    }),
  );
  const context = createContext({
    status,
    slot: claim => {
      claims.push(claim);
      return vi.fn();
    },
  });

  VccBrainTuiPlugin.setup(context);

  await vi.waitFor(() => expect(status).toHaveBeenCalledWith({ refresh: false }, undefined));
  expect(claims.map(claim => "append" in claim && claim.append)).toEqual([
    "home.footer.status",
    "sidebar.content",
  ]);
});

test("queries status when the initial home location resolves", async () => {
  const claims: SlotClaim[] = [];
  const location: { current: { directory: string } | undefined } = { current: undefined };
  const status = vi.fn(() =>
    Promise.resolve({ detail: "v2.0.0", user: "loaded", private: "loaded", shared: "loaded" }),
  );
  const context = createContext({
    status,
    slot: claim => {
      claims.push(claim);
      return vi.fn();
    },
  });
  Object.defineProperty(context, "location", { get: () => location.current });
  VccBrainTuiPlugin.setup(context);

  const home = claims.find(claim => "append" in claim && claim.append === "home.footer.status");
  if (home === undefined) throw new Error("Home footer slot was not registered");
  home.render({});
  expect(effects).toHaveLength(1);
  effects[0]?.();
  location.current = { directory: "/project" };
  effects[0]?.();

  await vi.waitFor(() =>
    expect(status).toHaveBeenCalledWith(
      { refresh: false },
      { location: { directory: "/project" } },
    ),
  );
  effects.length = 0;
});

test("shows server notification events as toasts", () => {
  const show = vi.fn();
  const context = createContext({
    show,
    listen: callback => {
      callback({
        details: {
          type: "rpc.jwitmann.vcc-brain.toast",
          data: { title: "VCC Brain Error", message: "failed", variant: "error" },
        },
      });
      return vi.fn();
    },
  });

  const cleanup = VccBrainTuiPlugin.setup(context);

  expect(show).toHaveBeenCalledWith({
    title: "VCC Brain Error",
    message: "failed",
    variant: "error",
    duration: 10_000,
  });
  expect(cleanup).toEqual(expect.any(Function));
});

test("labels connecting, ready, and unavailable states", () => {
  expect(statusLabel({ connection: "connecting", detail: "v1.2.3" })).toBe(
    "VCC Brain Connecting... (v1.2.3)",
  );
  expect(
    statusLabel({
      connection: "ready",
      detail: "Local Build",
      user: "loaded",
      private: "loaded",
      shared: "loaded",
    }),
  ).toBe("VCC Brain Ready (Local Build)");
  expect(statusLabel({ connection: "unavailable", detail: "v1.2.3" })).toBe(
    "VCC Brain Unavailable (v1.2.3)",
  );
});

test("refreshes status after a top-level session becomes idle", async () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const status = vi.fn(() =>
    Promise.resolve({
      detail: "v1.2.3",
      user: "loaded",
      private: "loaded",
      shared: "loaded",
    }),
  );
  const context = createContext({
    on: (type, callback) => {
      handlers.set(type, callback);
      return vi.fn();
    },
    session: { parentID: undefined, location: { directory: "/project" } },
    status,
  });
  VccBrainTuiPlugin.setup(context);
  await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));

  handlers.get("session.status")?.({
    data: { sessionID: "session-one", status: { type: "busy" } },
  });
  handlers.get("session.status")?.({
    data: { sessionID: "session-one", status: { type: "idle" } },
  });

  await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
  expect(status).toHaveBeenLastCalledWith(
    { refresh: true },
    { location: { directory: "/project" } },
  );
});

test("supersedes an in-flight query with the current client after reconnect", async () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const claims: SlotClaim[] = [];
  let resolveFirst: ((value: unknown) => void) | undefined;
  const firstStatus = vi.fn(
    () =>
      new Promise(resolve => {
        resolveFirst = resolve;
      }),
  );
  const secondStatus = vi.fn(() =>
    Promise.resolve({
      detail: "v1.2.3",
      user: "loaded",
      private: "loaded",
      shared: "loaded",
    }),
  );
  let client = { rpc: () => ({ status: firstStatus }) };
  const context = createContext({
    on: (type, callback) => {
      handlers.set(type, callback);
      return vi.fn();
    },
    slot: claim => {
      claims.push(claim);
      return vi.fn();
    },
  });
  Object.defineProperty(context, "client", { get: () => client });

  VccBrainTuiPlugin.setup(context);
  await vi.waitFor(() => expect(firstStatus).toHaveBeenCalledTimes(1));
  const home = claims.find(claim => "append" in claim && claim.append === "home.footer.status");
  if (home === undefined) throw new Error("Home footer slot was not registered");
  const element = home.render({}) as unknown as {
    readonly props: { readonly status: () => unknown };
  };
  effects.length = 0;

  // Leave the first request unresolved: a hung pre-reconnect client must not
  // block the renewed client's forced refresh.
  client = { rpc: () => ({ status: secondStatus }) };
  handlers.get("server.connected")?.();

  await vi.waitFor(() => expect(secondStatus).toHaveBeenCalledTimes(1));
  expect(secondStatus).toHaveBeenCalledWith({ refresh: true }, undefined);
  expect(firstStatus).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(element.props.status()).toMatchObject({
      connection: "ready",
      detail: "v1.2.3",
      user: "loaded",
    }),
  );

  resolveFirst?.({
    detail: "stale",
    user: "error",
    private: "error",
    shared: "error",
  });
  // Drain the superseded request's promise callbacks and confirm they were
  // ignored instead of replacing the renewed client's ready state.
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
  }
  expect(secondStatus).toHaveBeenCalledTimes(1);
  expect(element.props.status()).toMatchObject({
    connection: "ready",
    detail: "v1.2.3",
    user: "loaded",
  });
});

function createContext(overrides: {
  readonly listen?: (
    callback: (event: { details: { type: string; data: unknown } }) => void,
  ) => () => void;
  readonly show?: (input: unknown) => void;
  readonly on?: (type: string, callback: (event: unknown) => void) => () => void;
  readonly session?: {
    readonly parentID: string | undefined;
    readonly location: { readonly directory: string };
  };
  readonly slot?: (claim: SlotClaim) => () => void;
  readonly status?: (input: unknown, options: unknown) => Promise<unknown>;
}): Context {
  return {
    client: {
      rpc: () => ({ status: overrides.status ?? vi.fn(() => new Promise(() => undefined)) }),
    },
    data: {
      listen: overrides.listen ?? vi.fn(() => vi.fn()),
      on: overrides.on ?? vi.fn(() => vi.fn()),
      session: { get: vi.fn(() => overrides.session) },
    },
    location: undefined,
    theme: {
      text: {
        default: "white",
        subdued: "gray",
        feedback: {
          error: { default: "red" },
          success: { default: "green" },
          warning: { default: "yellow" },
        },
      },
    },
    ui: {
      slot: overrides.slot ?? vi.fn(() => vi.fn()),
      toast: { show: overrides.show ?? vi.fn() },
    },
  } as unknown as Context;
}
