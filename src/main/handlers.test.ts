import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type AksStatus, IPC } from "../common/ipc";
import { type AccountInfo, NeedsSignInError } from "./auth";
import { CredentialBroker } from "./broker";
import { AksCatalog } from "./catalog";
import { AksController } from "./controller";
import {
  type AksHandlers,
  createHandlers,
  createUnavailableHandlers,
  type HandlerDeps,
  handlerEntries,
  RESET_ADMIN_NOTE,
} from "./handlers";
import { KubeconfigWriter } from "./kubeconfig";
import { type CredentialsLike, SecretStore } from "./secret-store";

import type { AksCluster, ClusterOverrides } from "../common/model";
import type { DiscoveryResult } from "./discovery";

const cluster = (key: string, accountIds = ["a"]): AksCluster => ({
  key,
  resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/${key}`,
  name: key,
  tenantId: "11111111-1111-1111-1111-111111111111",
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
  accountIds,
});

const TENANT = "11111111-1111-1111-1111-111111111111";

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
    clientId: "04b07795-8ddb-461a-bbee-02f9e1bf7b46",
    setClientId: vi.fn((id: string) => {
      store.clientId = id;
    }),
    concurrency: 4,
    setConcurrency: vi.fn((n: number) => {
      store.concurrency = n;
    }),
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
      showSignedIn: vi.fn((info: { accountId: string }) => calls.push(`showSignedIn:${info.accountId}`)),
      dropAccount: vi.fn((id: string) => calls.push(`dropAccount:${id}`)),
      exclusive: async <T>(task: () => Promise<T>): Promise<T> => {
        calls.push("exclusive");
        return task();
      },
    },
    auth: {
      addAccount: vi.fn(log("addAccount", { accountId: "a", username: "u", homeTenantId: "h" })),
      signInTenant: vi.fn(
        log<AccountInfo | undefined>("signInTenant", { accountId: "a", username: "u", homeTenantId: "h" }),
      ),
      signOut: vi.fn(log("signOut", over.signOut ?? { last: false })),
    },
    discovery: { refreshClusterConfig: vi.fn(log("refreshClusterConfig")) },
    broker: {
      resetAdmin: vi.fn(log("resetAdmin")),
      invalidateAll: vi.fn(() => {
        calls.push("invalidateAll");
      }),
      withAdminWritesBlocked: async <T>(task: () => Promise<T>): Promise<T> => {
        calls.push("blockAdmin");
        try {
          return await task();
        } finally {
          calls.push("unblockAdmin");
        }
      },
    },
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
    diagnostics: {
      events: () => [{ time: "2026-12-17T12:00:00.000Z", level: "warn" as const, message: "denied" }],
      openLogFolder: vi.fn(async () => undefined),
    },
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

  it("refreshCluster invalidates in-flight admin fetches and resets admin before refreshing the config", async () => {
    const { handlers, deps, calls } = setup();
    await expect(handlers.refreshCluster("k1")).resolves.toEqual({ ok: true, value: undefined });
    expect(calls).toEqual(["invalidateAll", "resetAdmin", "refreshClusterConfig", "applyAll"]);
    expect(deps.discovery.refreshClusterConfig).toHaveBeenCalledWith(deps.store.clusters.k1);
  });

  it("refreshCluster reports a failed credential call and marks needs-sign-in", async () => {
    const { handlers, deps, calls } = setup();
    deps.discovery.refreshClusterConfig.mockRejectedValueOnce(new NeedsSignInError({ accountId: "a", tenantId: "t1" }));
    const result = await handlers.refreshCluster("k1");
    expect(result.ok).toBe(false);
    expect(deps.controller.markNeedsSignIn).toHaveBeenCalledWith("a", "t1");
    expect(calls).not.toContain("applyAll");
    expect(calls).toContain("resetAdmin");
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
    expect(calls).toEqual([
      "exclusive",
      "blockAdmin",
      "signOut",
      "catalog.clear",
      "rotateNonce",
      "setNonce",
      "cleanupOrphans",
      "unblockAdmin",
    ]);
    expect(deps.setNonce).toHaveBeenCalledWith("f".repeat(64));
    expect(store.clusters).toEqual({});
    expect(deps.controller.refreshAfterChange).not.toHaveBeenCalled();
    expect(deps.forgetAccount).toHaveBeenCalledWith("a");
  });

  it("signOut of one of several accounts prunes locally first, then refreshes (which forgets what vanished)", async () => {
    const { handlers, deps, calls, store } = setup();
    store.clusters = { k1: cluster("k1", ["a", "b"]), k2: cluster("k2", ["a"]), k3: cluster("k3", ["b"]) };
    deps.controller.refreshAfterChange.mockImplementationOnce(async () => {
      calls.push("refreshAfterChange");
      store.clusters = { k1: cluster("k1", ["b"]) };
    });
    await expect(handlers.signOut("a")).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([
      "exclusive",
      "blockAdmin",
      "signOut",
      "dropAccount:a",
      "deleteAdmin:k1",
      "deleteAdmin:k2",
      "applyAll",
      "unblockAdmin",
      "refreshAfterChange",
    ]);
    expect(deps.catalog.clear).not.toHaveBeenCalled();
    expect(deps.secrets.rotateNonce).not.toHaveBeenCalled();
  });

  it("signOut reports a failure when a sealed store refuses the deletion, so it is not taken for done", async () => {
    const { handlers, deps } = setup({ signOut: { last: true } });
    deps.auth.signOut.mockRejectedValueOnce(new Error("The AKS connector is stopping"));
    await expect(handlers.signOut("a")).resolves.toEqual({ ok: false, error: "The AKS connector is stopping" });
  });

  it("signOut of one of several accounts revokes its clusters even when the refresh fails", async () => {
    const { handlers, deps, store } = setup();
    store.clusters = { k1: cluster("k1", ["a", "b"]), k2: cluster("k2", ["a"]) };
    deps.controller.refreshAfterChange.mockRejectedValueOnce(new Error("ARM GET /tenants failed: 503"));
    // The sign-out itself succeeded; the controller shows the refresh error in the status.
    await expect(handlers.signOut("a")).resolves.toEqual({ ok: true, value: undefined });
    expect(Object.keys(store.clusters)).toEqual(["k1"]);
    expect(store.clusters.k1.accountIds).toEqual(["b"]);
    expect(deps.secrets.deleteAdmin).toHaveBeenCalledWith("k2");
    // Its admin secret may have come from the signed-out account: the remaining account fetches its own.
    expect(deps.secrets.deleteAdmin).toHaveBeenCalledWith("k1");
    // The catalog drops the vanished cluster through applyAll of the pruned store.
    expect(deps.controller.applyAll).toHaveBeenCalledTimes(1);
    expect(deps.forgetAccount).toHaveBeenCalledWith("a");
  });

  it("signOut of one of several accounts succeeds when the endpoint is down for the catalog apply", async () => {
    const { handlers, deps, store } = setup();
    store.clusters = { k1: cluster("k1", ["a", "b"]), k2: cluster("k2", ["a"]) };
    deps.controller.applyAll.mockRejectedValueOnce(new Error("Credential endpoint is not running"));
    await expect(handlers.signOut("a")).resolves.toEqual({ ok: true, value: undefined });
    expect(Object.keys(store.clusters)).toEqual(["k1"]);
    expect(deps.secrets.deleteAdmin).toHaveBeenCalledWith("k2");
    expect(deps.controller.refreshAfterChange).toHaveBeenCalled();
    expect(deps.controller.update).toHaveBeenCalledWith({ error: "Credential endpoint is not running" });
  });

  it("setOverrides stores and applies without ARM calls", async () => {
    const { handlers, deps, calls, store } = setup();
    store.clusters.k1 = cluster("k1", ["a", "b"]);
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

  it("setOverrides refuses an account that does not see the cluster, storing nothing", async () => {
    const { handlers, deps } = setup();
    await expect(handlers.setOverrides("k1", { mode: "admin", accountId: "b" })).resolves.toEqual({
      ok: false,
      error: "The account does not see this cluster",
    });
    expect(deps.store.setOverrides).not.toHaveBeenCalled();
    expect(deps.controller.applyAll).not.toHaveBeenCalled();
  });

  it("setClientId stores a GUID without touching clusters, catalog or ARM", async () => {
    const { handlers, deps, calls, store } = setup();
    const id = "11111111-2222-3333-4444-555555555555";
    await expect(handlers.setClientId(id)).resolves.toEqual({ ok: true, value: undefined });
    expect(store.clientId).toBe(id);
    expect(calls).toEqual([]);
    expect(deps.store.setClusters).not.toHaveBeenCalled();
  });

  it("setClientId refuses anything but a GUID, storing nothing", async () => {
    const { handlers, store } = setup();
    for (const bad of ["not-a-guid", "", 42, undefined, { id: "x" }]) {
      await expect(handlers.setClientId(bad)).resolves.toEqual({ ok: false, error: "Invalid client ID" });
    }
    expect(store.setClientId).not.toHaveBeenCalled();
  });

  it("setConcurrency stores a whole number from 1 to 16 and refuses anything else", async () => {
    const { handlers, calls, store } = setup();
    await expect(handlers.setConcurrency(8)).resolves.toEqual({ ok: true, value: undefined });
    expect(store.concurrency).toBe(8);
    for (const bad of [0, 17, 2.5, Number.NaN, "8", undefined]) {
      await expect(handlers.setConcurrency(bad)).resolves.toEqual({
        ok: false,
        error: "Parallel credential calls must be a whole number from 1 to 16",
      });
    }
    expect(store.setConcurrency).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it("resetAdmin deletes the admin cache and says when it takes effect", async () => {
    const { handlers, deps } = setup();
    await expect(handlers.resetAdmin("k1")).resolves.toEqual({ ok: true, value: RESET_ADMIN_NOTE });
    expect(RESET_ADMIN_NOTE).toContain("takes effect after reconnect");
    expect(deps.broker.resetAdmin).toHaveBeenCalledWith("k1");
  });

  it("addAccount signs in, shows the account at once, and then refreshes", async () => {
    const { handlers, calls, deps } = setup();
    await expect(handlers.addAccount()).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual(["addAccount", "showSignedIn:a", "refreshAfterChange"]);
    expect(deps.controller.showSignedIn).toHaveBeenCalledWith({ accountId: "a", username: "u", homeTenantId: "h" });
    expect(deps.controller.update).toHaveBeenCalledWith({ signingIn: true });
    expect(deps.controller.update).toHaveBeenLastCalledWith({ signingIn: false });
  });

  it("signInTenant validates its arguments, signs in and refreshes", async () => {
    const { handlers, calls, deps } = setup();
    await expect(handlers.signInTenant("a", 3)).resolves.toEqual({ ok: false, error: "Invalid arguments" });
    await expect(handlers.signInTenant("a", TENANT)).resolves.toMatchObject({ ok: true });
    expect(deps.auth.signInTenant).toHaveBeenCalledWith("a", TENANT);
    await expect(handlers.signInTenant("a", "contoso.onmicrosoft.com")).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([
      "signInTenant",
      "showSignedIn:a",
      "refreshAfterChange",
      "signInTenant",
      "showSignedIn:a",
      "refreshAfterChange",
    ]);
  });

  it("signInTenant shows nothing new when the sign-in returned no account", async () => {
    const { handlers, calls, deps } = setup();
    deps.auth.signInTenant.mockImplementationOnce(async () => undefined);
    await expect(handlers.signInTenant("a", TENANT)).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual(["refreshAfterChange"]);
  });

  it.each(["t1", "../common", "organizations/x", "a b", "contoso", `${"x".repeat(64)}.example`])(
    "signInTenant refuses the tenant %j, which is neither a GUID nor a domain",
    async (tenantId) => {
      const { handlers, deps } = setup();
      await expect(handlers.signInTenant("a", tenantId)).resolves.toEqual({ ok: false, error: "Invalid arguments" });
      expect(deps.auth.signInTenant).not.toHaveBeenCalled();
    },
  );

  it("allows one interactive sign-in at a time", async () => {
    const { handlers, deps } = setup();
    let finish!: () => void;
    deps.auth.addAccount.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "a", username: "u", homeTenantId: "h" }))),
    );
    const first = handlers.addAccount();
    await expect(handlers.addAccount()).resolves.toEqual({ ok: false, error: "Sign-in already in progress" });
    await expect(handlers.signInTenant("a", TENANT)).resolves.toEqual({
      ok: false,
      error: "Sign-in already in progress",
    });
    finish();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(handlers.addAccount()).resolves.toMatchObject({ ok: true });
  });

  it("cancels a sign-in at once, frees the slot, and removes a new account whose sign-in completes later", async () => {
    const { handlers, deps } = setup();
    let finish!: () => void;
    deps.auth.addAccount.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "late", username: "x", homeTenantId: "h" }))),
    );
    const first = handlers.addAccount();
    await expect(handlers.cancelSignIn()).resolves.toEqual({ ok: true, value: undefined });
    await expect(first).resolves.toEqual({ ok: false, error: "Sign-in cancelled" });
    expect(deps.controller.update).toHaveBeenLastCalledWith({ signingIn: false });
    // The slot is free: a new sign-in starts.
    await expect(handlers.addAccount()).resolves.toEqual({ ok: true, value: undefined });
    finish();
    await vi.waitFor(() => expect(deps.auth.signOut).toHaveBeenCalledWith("late"));
    expect(deps.controller.showSignedIn).not.toHaveBeenCalledWith(expect.objectContaining({ accountId: "late" }));
  });

  it("returns the recent events and opens the log folder", async () => {
    const { handlers, deps } = setup();
    await expect(handlers.events()).resolves.toEqual({
      ok: true,
      value: [{ time: "2026-12-17T12:00:00.000Z", level: "warn", message: "denied" }],
    });
    await expect(handlers.openLogFolder()).resolves.toEqual({ ok: true, value: undefined });
    expect(deps.diagnostics.openLogFolder).toHaveBeenCalledTimes(1);
  });

  it("cancelSignIn without a sign-in in progress does nothing", async () => {
    const { handlers, deps } = setup();
    await expect(handlers.cancelSignIn()).resolves.toEqual({ ok: true, value: undefined });
    expect(deps.controller.update).not.toHaveBeenCalled();
  });

  it("times out a sign-in, frees the slot, and removes a new account whose sign-in completes later", async () => {
    vi.useFakeTimers();
    const { handlers, deps } = setup();
    let finish!: () => void;
    deps.auth.addAccount.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "late", username: "x", homeTenantId: "h" }))),
    );
    const first = handlers.addAccount();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toEqual({ ok: false, error: "Sign-in timed out" });
    expect(deps.controller.update).toHaveBeenLastCalledWith({ signingIn: false });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    // Another OS account could have finished it with its own account through the listener MSAL leaves open.
    expect(deps.auth.signOut).toHaveBeenCalledWith("late");
    expect(deps.controller.showSignedIn).not.toHaveBeenCalled();
  });

  it("keeps a known account whose sign-in completes after the timeout, and refreshes", async () => {
    vi.useFakeTimers();
    const { handlers, deps } = setup();
    deps.controller.status.mockReturnValue({
      ...STATUS,
      accounts: [{ accountId: "a", username: "u", state: "ok", tenants: [] }],
    });
    let finish!: () => void;
    deps.auth.signInTenant.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ accountId: "a", username: "u", homeTenantId: "h" }))),
    );
    const first = handlers.signInTenant("a", TENANT);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(first).resolves.toEqual({ ok: false, error: "Sign-in timed out" });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.auth.signOut).not.toHaveBeenCalled();
    expect(deps.controller.showSignedIn).toHaveBeenCalledWith({ accountId: "a", username: "u", homeTenantId: "h" });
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
    await expect(handlers.setClientId("11111111-2222-3333-4444-555555555555")).resolves.toEqual(refused);
    await expect(handlers.setConcurrency(8)).resolves.toEqual(refused);
    await expect(handlers.cancelSignIn()).resolves.toEqual(refused);
    // Without diagnostics there is nothing to show either.
    await expect(handlers.events()).resolves.toEqual({ ok: true, value: [] });
  });

  it("serves the diagnostics without secure storage, where they matter most", async () => {
    const status = { ...STATUS, storage: "unavailable" as const };
    const openLogFolder = vi.fn(async () => undefined);
    const events = () => [{ time: "t", level: "warn" as const, message: "Secure storage is unavailable" }];
    const handlers = createUnavailableHandlers(() => status, undefined, undefined, { events, openLogFolder });
    await expect(handlers.events()).resolves.toEqual({ ok: true, value: events() });
    await expect(handlers.openLogFolder()).resolves.toEqual({ ok: true, value: undefined });
  });

  it("stores the settings when given the loaded store: they do not need secure storage", async () => {
    const status = { ...STATUS, storage: "unavailable" as const };
    const store = { setClientId: vi.fn(), setConcurrency: vi.fn() };
    const handlers = createUnavailableHandlers(() => status, undefined, store);
    const id = "11111111-2222-3333-4444-555555555555";
    await expect(handlers.setClientId(id)).resolves.toEqual({ ok: true, value: undefined });
    expect(store.setClientId).toHaveBeenCalledWith(id);
    await expect(handlers.setClientId("bad")).resolves.toEqual({ ok: false, error: "Invalid client ID" });
    expect(store.setClientId).toHaveBeenCalledTimes(1);
    await expect(handlers.setConcurrency(2)).resolves.toEqual({ ok: true, value: undefined });
    expect(store.setConcurrency).toHaveBeenCalledWith(2);
  });
});

describe("handlerEntries", () => {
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
        "setClientId",
        "setConcurrency",
        "cancelSignIn",
        "events",
        "openLogFolder",
      ].map((name) => [name, vi.fn(async (...args: unknown[]) => ({ name, args }))]),
    ) as unknown as AksHandlers;
    for (const [channel, handler] of handlerEntries(handlers)) bound.set(channel, handler);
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
    await expect(bound.get(IPC.setConcurrency)?.({}, 8)).resolves.toEqual({ name: "setConcurrency", args: [8] });
    await expect(bound.get(IPC.setClientId)?.({}, "id")).resolves.toEqual({ name: "setClientId", args: ["id"] });
    await expect(bound.get(IPC.signOut)?.({}, "a")).resolves.toEqual({ name: "signOut", args: ["a"] });
    await expect(bound.get(IPC.status)?.({}, "ignored")).resolves.toEqual({ name: "status", args: [] });
  });
});

describe("last sign-out against a refresh in flight", () => {
  const HEX_KEY = "1".repeat(64);

  it("leaves no clusters, entities, files or accounts when the older refresh finishes after it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aks-signout-"));
    try {
      const account = { accountId: "a", username: "a@example.com", state: "ok" as const, tenants: [] };
      let release!: (r: DiscoveryResult) => void;
      const results: Array<Promise<DiscoveryResult>> = [
        Promise.resolve({ clusters: [cluster(HEX_KEY)], accounts: [account] }),
        new Promise((r) => {
          release = r;
        }),
      ];
      const store = {
        clusters: {} as Record<string, AksCluster>,
        setClusters(c: Record<string, AksCluster>) {
          store.clusters = c;
        },
        setLastRefresh: () => undefined,
        setOverrides: () => undefined,
        setClientId: () => undefined,
        setConcurrency: () => undefined,
      };
      const writer = new KubeconfigWriter(dir);
      let nonce = "n".repeat(64);
      const catalog = new AksCatalog({
        writer,
        exec: async () => ({ execPath: "/node", helperPath: "/helper.mjs", endpoint: "ep", nonce }),
        usernameOf: (id) => controller.usernameOf(id),
        getInfo: () => ({ endpoints: { public: { server: "https://k1:443", certificateAuthorityData: "" } } }),
        getOverrides: () => undefined,
        isConnected: () => false,
      });
      const controller = new AksController({
        discovery: { refresh: () => results.shift() ?? Promise.resolve({ clusters: [], accounts: [] }) },
        catalog,
        writer,
        store,
        initial: { storage: "available", helper: "ok", endpoint: "ok" },
      });
      const handlers = createHandlers({
        controller,
        auth: {
          addAccount: vi.fn(),
          signInTenant: vi.fn(),
          signOut: vi.fn(async () => ({ last: true })),
        },
        discovery: { refreshClusterConfig: vi.fn() },
        broker: { resetAdmin: vi.fn(), invalidateAll: vi.fn(), withAdminWritesBlocked: (task) => task() },
        catalog,
        secrets: { rotateNonce: async () => "r".repeat(64), deleteAdmin: vi.fn() },
        store,
        setNonce: (next) => {
          nonce = next;
        },
        forgetAccount: vi.fn(),
        diagnostics: { events: () => [], openLogFolder: async () => undefined },
      });

      await controller.refresh();
      expect(catalog.entities).toHaveLength(1);
      // A refresh that read the accounts before the sign-out is still running.
      const stale = controller.refresh();
      const signOut = handlers.signOut("a");
      await new Promise((r) => setTimeout(r, 5));
      release({ clusters: [cluster(HEX_KEY)], accounts: [account] });
      await expect(signOut).resolves.toMatchObject({ ok: true });
      await stale;

      expect(store.clusters).toEqual({});
      expect(catalog.entities).toHaveLength(0);
      expect(await writer.listKeys()).toEqual([]);
      expect(controller.status().accounts).toEqual([]);
      expect(nonce).toBe("r".repeat(64));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("sign-out against an admin fetch that starts while it runs", () => {
  const adminCluster = { ...cluster("k1"), aadManaged: false };
  const adminKubeconfig = Buffer.from(
    stringify({
      clusters: [{ name: "c", cluster: { server: "https://k1:443", "certificate-authority-data": "Q0E=" } }],
      users: [{ name: "u", user: { token: "adm-tok" } }],
    }),
  ).toString("base64");

  function raceSetup() {
    const values = new Map<string, string>();
    const creds: CredentialsLike = {
      isAvailable: async () => true,
      get: async (k) => values.get(k),
      set: async (k, v) => void values.set(k, v),
      delete: async (k) => void values.delete(k),
      keys: async () => [...values.keys()],
    };
    const secrets = new SecretStore(creds);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const listAdminCredential = vi.fn(async () => {
      await gate;
      return adminKubeconfig;
    });
    const broker = new CredentialBroker({
      auth: { getToken: vi.fn() },
      armFor: () => ({ listAdminCredential }),
      secrets,
      getCluster: (k) => (k === "k1" ? adminCluster : undefined),
      getOverrides: () => undefined,
      getInfo: () => ({ endpoints: { public: { server: "https://k1:443", certificateAuthorityData: "" } } }),
      onNeedsSignIn: vi.fn(),
      needsSignIn: () => false,
    });
    const { deps } = setup({ signOut: { last: true } });
    return { values, secrets, broker, deps, listAdminCredential, release };
  }

  it("leaves no admin secret when the fetch resolves after the sign-out returned", async () => {
    const s = raceSetup();
    let pending: Promise<unknown> | undefined;
    const handlers = createHandlers({
      ...s.deps,
      broker: s.broker,
      secrets: s.secrets,
      auth: {
        ...s.deps.auth,
        signOut: vi.fn(async () => {
          // A kubectl exec arrives after the sign-out began but before the keys are deleted.
          pending = s.broker.resolve("k1").catch(() => undefined);
          // Long enough for an unguarded fetch to reach ARM.
          await new Promise((r) => setTimeout(r, 5));
          await s.secrets.clearAll();
          return { last: true };
        }),
      },
    });

    await expect(handlers.signOut("a")).resolves.toMatchObject({ ok: true });
    s.release();
    await pending;
    await s.secrets.drain();

    expect([...s.values.keys()].filter((k) => k.startsWith("admin."))).toEqual([]);
  });

  it("leaves no admin secret when the fetch resolves between the key deletion and the end of the sign-out", async () => {
    const s = raceSetup();
    let pending: Promise<unknown> | undefined;
    const handlers = createHandlers({
      ...s.deps,
      broker: s.broker,
      secrets: s.secrets,
      auth: {
        ...s.deps.auth,
        signOut: vi.fn(async () => {
          pending = s.broker.resolve("k1").catch(() => undefined);
          // Long enough for an unguarded fetch to reach ARM.
          await new Promise((r) => setTimeout(r, 5));
          await s.secrets.clearAll();
          s.release();
          await pending;
          return { last: true };
        }),
      },
    });

    await expect(handlers.signOut("a")).resolves.toMatchObject({ ok: true });
    await s.secrets.drain();

    expect([...s.values.keys()].filter((k) => k.startsWith("admin."))).toEqual([]);
  });
});
