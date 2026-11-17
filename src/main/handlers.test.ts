import { afterEach, describe, expect, it, vi } from "vitest";
import { type AksStatus, IPC } from "../common/ipc";
import { NeedsSignInError } from "./auth";
import {
  type AksHandlers,
  bindHandlers,
  createHandlers,
  createUnavailableHandlers,
  type HandlerDeps,
  RESET_ADMIN_NOTE,
} from "./handlers";

import type { AksCluster, ClusterOverrides } from "../common/model";

const cluster = (key: string): AksCluster => ({
  key,
  resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/${key}`,
  name: key,
  tenantId: "t1",
  tenantName: "T",
  subscriptionId: "s",
  subscriptionName: "S",
  resourceGroup: "rg",
  location: "westeurope",
  kubernetesVersion: "1.30.0",
  powerState: "Running",
  aadManaged: true,
  aadLegacy: false,
  azureRbac: false,
  localAccountsDisabled: false,
  privateCluster: false,
  fqdn: `${key}.example.io`,
  accountIds: ["a"],
});

const STATUS: AksStatus = {
  storage: "available",
  helper: "ok",
  endpoint: "ok",
  accounts: [],
  refreshing: false,
  signingIn: false,
};

function setup(over: { signOut?: { last: boolean } } = {}) {
  const calls: string[] = [];
  const log =
    <T = void>(name: string, value?: T) =>
    async (..._args: unknown[]): Promise<T> => {
      calls.push(name);
      return value as T;
    };
  const store = {
    clusters: { k1: cluster("k1"), k2: cluster("k2") } as Record<string, AksCluster>,
    overrides: {} as Record<string, ClusterOverrides>,
    setClusters: vi.fn((c: Record<string, AksCluster>) => {
      store.clusters = c;
    }),
    setOverrides: vi.fn((key: string, o: ClusterOverrides | undefined) => {
      calls.push("store.setOverrides");
      if (o === undefined) delete store.overrides[key];
      else store.overrides[key] = o;
    }),
  };
  const deps = {
    controller: {
      status: vi.fn(() => STATUS),
      update: vi.fn(),
      refresh: vi.fn(log("refresh")),
      refreshAfterChange: vi.fn(async () => {
        calls.push("refreshAfterChange");
        // Discovery no longer sees k2.
        store.clusters = { k1: cluster("k1") };
      }),
      applyAll: vi.fn(log("applyAll")),
      cleanupOrphans: vi.fn(log("cleanupOrphans")),
      markNeedsSignIn: vi.fn(),
    },
    auth: {
      addAccount: vi.fn(log("addAccount", { accountId: "a", username: "u", homeTenantId: "h" })),
      signInTenant: vi.fn(log("signInTenant")),
      signOut: vi.fn(log("signOut", over.signOut ?? { last: false })),
    },
    discovery: { refreshClusterConfig: vi.fn(log("refreshClusterConfig")) },
    broker: { resetAdmin: vi.fn(log("resetAdmin")) },
    catalog: { clear: vi.fn(log("catalog.clear")) },
    secrets: {
      rotateNonce: vi.fn(log("rotateNonce", "f".repeat(64))),
      deleteAdmin: vi.fn(async (key: string) => {
        calls.push(`deleteAdmin:${key}`);
      }),
    },
    arm: { listUserCredential: vi.fn(), listAdminCredential: vi.fn() },
    store,
    setNonce: vi.fn((_n: string) => calls.push("setNonce")),
    forgetAccount: vi.fn(),
    signInTimeoutMs: 1000,
  } satisfies HandlerDeps & { arm: unknown };
  return { handlers: createHandlers(deps), deps, calls, store };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createHandlers", () => {
  it("status returns the controller status", async () => {
    const { handlers } = setup();
    await expect(handlers.status()).resolves.toEqual({ ok: true, value: STATUS });
  });

  it("refreshCluster resets admin before refreshing the cluster config, then applies", async () => {
    const { handlers, deps, calls } = setup();
    await expect(handlers.refreshCluster("k1")).resolves.toEqual({ ok: true, value: undefined });
    expect(calls).toEqual(["resetAdmin", "refreshClusterConfig", "applyAll"]);
    expect(deps.discovery.refreshClusterConfig).toHaveBeenCalledWith(deps.store.clusters.k1);
  });

  it("refreshCluster rejects an unknown key without side effects", async () => {
    const { handlers, calls } = setup();
    await expect(handlers.refreshCluster("nope")).resolves.toEqual({ ok: false, error: "Unknown cluster" });
    await expect(handlers.refreshCluster(42)).resolves.toEqual({ ok: false, error: "Unknown cluster" });
    expect(calls).toEqual([]);
  });

  it("signOut of the last account clears the catalog, then rotates the nonce and hands it to the server", async () => {
    const { handlers, deps, calls, store } = setup({ signOut: { last: true } });
    await expect(handlers.signOut("a")).resolves.toMatchObject({ ok: true });
    expect(calls.slice(0, 4)).toEqual(["signOut", "catalog.clear", "rotateNonce", "setNonce"]);
    expect(deps.setNonce).toHaveBeenCalledWith("f".repeat(64));
    expect(store.clusters).toEqual({});
    expect(deps.controller.refreshAfterChange).not.toHaveBeenCalled();
    expect(deps.forgetAccount).toHaveBeenCalledWith("a");
  });

  it("signOut of one of several accounts refreshes and drops admin caches of vanished clusters", async () => {
    const { handlers, deps, calls } = setup();
    await expect(handlers.signOut("a")).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual(["signOut", "refreshAfterChange", "deleteAdmin:k2"]);
    expect(deps.catalog.clear).not.toHaveBeenCalled();
    expect(deps.secrets.rotateNonce).not.toHaveBeenCalled();
  });

  it("setOverrides stores and applies without ARM calls", async () => {
    const { handlers, deps, calls } = setup();
    await expect(handlers.setOverrides("k1", { server: "private", mode: "admin", accountId: "b" })).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    expect(deps.store.overrides.k1).toEqual({ server: "private", mode: "admin", accountId: "b" });
    expect(calls).toEqual(["store.setOverrides", "applyAll"]);
    expect(deps.arm.listUserCredential).not.toHaveBeenCalled();
    expect(deps.arm.listAdminCredential).not.toHaveBeenCalled();
    expect(deps.discovery.refreshClusterConfig).not.toHaveBeenCalled();
  });

  it("setOverrides drops unknown fields and values, and clears with undefined", async () => {
    const { handlers, deps } = setup();
    await handlers.setOverrides("k1", { server: "nowhere", mode: "entra", extra: 1, accountId: 5 });
    expect(deps.store.overrides.k1).toEqual({ mode: "entra" });
    await handlers.setOverrides("k1", undefined);
    expect(deps.store.overrides.k1).toBeUndefined();
    await expect(handlers.setOverrides("nope", {})).resolves.toEqual({ ok: false, error: "Unknown cluster" });
  });

  it("resetAdmin deletes the admin cache and says when it takes effect", async () => {
    const { handlers, deps } = setup();
    await expect(handlers.resetAdmin("k1")).resolves.toEqual({ ok: true, value: RESET_ADMIN_NOTE });
    expect(RESET_ADMIN_NOTE).toContain("takes effect after reconnect");
    expect(deps.broker.resetAdmin).toHaveBeenCalledWith("k1");
  });

  it("addAccount signs in and then refreshes", async () => {
    const { handlers, calls, deps } = setup();
    await expect(handlers.addAccount()).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual(["addAccount", "refreshAfterChange"]);
    expect(deps.controller.update).toHaveBeenCalledWith({ signingIn: true });
    expect(deps.controller.update).toHaveBeenLastCalledWith({ signingIn: false });
  });

  it("signInTenant validates its arguments, signs in and refreshes", async () => {
    const { handlers, calls, deps } = setup();
    await expect(handlers.signInTenant("a", 3)).resolves.toEqual({ ok: false, error: "Invalid arguments" });
    await expect(handlers.signInTenant("a", "t1")).resolves.toMatchObject({ ok: true });
    expect(deps.auth.signInTenant).toHaveBeenCalledWith("a", "t1");
    expect(calls).toEqual(["signInTenant", "refreshAfterChange"]);
  });

  it("allows one interactive sign-in at a time", async () => {
    const { handlers, deps } = setup();
    let finish!: () => void;
    deps.auth.addAccount.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "a", username: "u", homeTenantId: "h" }))),
    );
    const first = handlers.addAccount();
    await expect(handlers.addAccount()).resolves.toEqual({ ok: false, error: "Sign-in already in progress" });
    await expect(handlers.signInTenant("a", "t")).resolves.toEqual({ ok: false, error: "Sign-in already in progress" });
    finish();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(handlers.addAccount()).resolves.toMatchObject({ ok: true });
  });

  it("times out a sign-in, frees the slot, and still refreshes if it completes later", async () => {
    vi.useFakeTimers();
    const { handlers, deps } = setup();
    let finish!: () => void;
    deps.auth.addAccount.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "a", username: "u", homeTenantId: "h" }))),
    );
    const first = handlers.addAccount();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toEqual({ ok: false, error: "Sign-in timed out" });
    expect(deps.controller.update).toHaveBeenLastCalledWith({ signingIn: false });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.controller.refreshAfterChange).toHaveBeenCalledTimes(1);
  });

  it("defaults the sign-in timeout to 5 minutes", async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const handlers = createHandlers({ ...deps, signInTimeoutMs: undefined });
    deps.auth.addAccount.mockImplementationOnce(() => new Promise(() => {}));
    const pending = handlers.addAccount();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(deps.controller.update).not.toHaveBeenLastCalledWith({ signingIn: false });
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, error: "Sign-in timed out" });
  });

  it("returns plain messages and marks needs-sign-in", async () => {
    const { handlers, deps } = setup();
    deps.controller.refresh.mockRejectedValueOnce(new NeedsSignInError({ accountId: "a", tenantId: "t1" }));
    await expect(handlers.refresh()).resolves.toEqual({ ok: false, error: "Sign in to Azure again" });
    expect(deps.controller.markNeedsSignIn).toHaveBeenCalledWith("a", "t1");
    deps.controller.refresh.mockRejectedValueOnce("weird");
    await expect(handlers.refresh()).resolves.toEqual({ ok: false, error: "Unexpected error" });
  });
});

describe("createUnavailableHandlers", () => {
  it("answers status and refuses everything else", async () => {
    const status = { ...STATUS, storage: "unavailable" as const };
    const handlers = createUnavailableHandlers(() => status);
    await expect(handlers.status()).resolves.toEqual({ ok: true, value: status });
    const refused = { ok: false, error: "Secure storage is unavailable" };
    await expect(handlers.addAccount()).resolves.toEqual(refused);
    await expect(handlers.signInTenant("a", "t")).resolves.toEqual(refused);
    await expect(handlers.signOut("a")).resolves.toEqual(refused);
    await expect(handlers.refresh()).resolves.toEqual(refused);
    await expect(handlers.refreshCluster("k")).resolves.toEqual(refused);
    await expect(handlers.resetAdmin("k")).resolves.toEqual(refused);
    await expect(handlers.setOverrides("k", {})).resolves.toEqual(refused);
  });
});

describe("bindHandlers", () => {
  it("binds every request channel and forwards the arguments after the event", async () => {
    const bound = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const handlers = Object.fromEntries(
      [
        "status",
        "addAccount",
        "signInTenant",
        "signOut",
        "refresh",
        "refreshCluster",
        "resetAdmin",
        "setOverrides",
      ].map((name) => [name, vi.fn(async (...args: unknown[]) => ({ name, args }))]),
    ) as unknown as AksHandlers;
    bindHandlers((channel, handler) => bound.set(channel, handler), handlers);
    const { statusChanged: _broadcast, ...requests } = IPC;
    expect([...bound.keys()].sort()).toEqual(Object.values(requests).sort());
    await expect(bound.get(IPC.signInTenant)?.({}, "a", "t")).resolves.toEqual({
      name: "signInTenant",
      args: ["a", "t"],
    });
    await expect(bound.get(IPC.setOverrides)?.({}, "k", { mode: "admin" })).resolves.toEqual({
      name: "setOverrides",
      args: ["k", { mode: "admin" }],
    });
    await expect(bound.get(IPC.signOut)?.({}, "a")).resolves.toEqual({ name: "signOut", args: ["a"] });
    await expect(bound.get(IPC.status)?.({}, "ignored")).resolves.toEqual({ name: "status", args: [] });
  });
});
