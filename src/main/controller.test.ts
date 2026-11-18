import { describe, expect, it, vi } from "vitest";
import { selectAccount } from "../common/model";
import { AksController, errorMessage } from "./controller";

import type { AksCluster, DiscoveryAccount } from "../common/model";
import type { DiscoveryResult } from "./discovery";

function cluster(key: string, tenantId = "t1"): AksCluster {
  return {
    key,
    resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/${key}`,
    name: key,
    tenantId,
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
  };
}

const account = (id: string, tenants: DiscoveryAccount["tenants"] = []): DiscoveryAccount => ({
  accountId: id,
  username: `${id}@example.com`,
  state: "ok",
  tenants,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(results: Array<Promise<DiscoveryResult> | DiscoveryResult> = [], platform?: NodeJS.Platform) {
  const store = {
    clusters: {} as Record<string, AksCluster>,
    lastRefresh: undefined as string | undefined,
    setClusters: vi.fn((c: Record<string, AksCluster>) => {
      store.clusters = c;
    }),
    setLastRefresh: vi.fn((iso: string | undefined) => {
      store.lastRefresh = iso;
    }),
  };
  const files: Array<{ tenantId: string; clusterKey: string }> = [];
  const calls: string[] = [];
  const discovery = {
    refresh: vi.fn(async () => {
      calls.push("discovery");
      const next = results.shift();
      if (next === undefined) return { clusters: [], accounts: [] };
      return next;
    }),
  };
  const catalog = {
    apply: vi.fn(async (list: AksCluster[]) => {
      calls.push(`apply:${list.map((c) => c.key).join(",")}`);
    }),
  };
  const writer = {
    listKeys: vi.fn(async () => [...files]),
    remove: vi.fn(async (tenantId: string, clusterKey: string) => {
      calls.push(`remove:${clusterKey}`);
      const i = files.findIndex((f) => f.clusterKey === clusterKey && f.tenantId === tenantId);
      if (i >= 0) files.splice(i, 1);
    }),
  };
  const removedClusters: string[][] = [];
  const onClustersRemoved = vi.fn(async (keys: string[]) => {
    calls.push(`forget:${keys.join(",")}`);
    removedClusters.push(keys);
  });
  const controller = new AksController({
    discovery,
    catalog,
    writer,
    store,
    onClustersRemoved,
    platform,
    now: () => new Date("2026-11-17T10:00:00Z"),
    initial: { storage: "available", storageSource: "host", helper: "ok", endpoint: "ok" },
  });
  return { controller, store, discovery, catalog, writer, files, calls, onClustersRemoved, removedClusters };
}

describe("AksController.refresh", () => {
  it("stores clusters and last refresh, applies the catalog and publishes accounts", async () => {
    const { controller, store, catalog } = setup([{ clusters: [cluster("k1")], accounts: [account("a")] }]);
    const seen: boolean[] = [];
    controller.onChange((s) => seen.push(s.refreshing));
    await controller.refresh();
    expect(Object.keys(store.clusters)).toEqual(["k1"]);
    expect(store.lastRefresh).toBe("2026-11-17T10:00:00.000Z");
    expect(catalog.apply).toHaveBeenCalledWith([store.clusters.k1]);
    expect(controller.status()).toMatchObject({ refreshing: false, accounts: [account("a")] });
    expect(seen).toEqual([true, false]);
  });

  it("knows usernames before the catalog is applied", async () => {
    const { controller, catalog } = setup([{ clusters: [cluster("k1")], accounts: [account("a")] }]);
    let name = "";
    catalog.apply.mockImplementationOnce(async () => {
      name = controller.usernameOf("a");
    });
    await controller.refresh();
    expect(name).toBe("a@example.com");
    expect(controller.usernameOf("missing")).toBe("");
  });

  it("serializes refreshes: concurrent callers share one run", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller, discovery } = setup([gate.promise]);
    const first = controller.refresh();
    const second = controller.refresh();
    expect(discovery.refresh).toHaveBeenCalledTimes(1);
    gate.resolve({ clusters: [], accounts: [] });
    await Promise.all([first, second]);
    expect(discovery.refresh).toHaveBeenCalledTimes(1);
    await controller.refresh();
    expect(discovery.refresh).toHaveBeenCalledTimes(2);
  });

  it("refreshAfterChange runs once more after an in-flight refresh, shared by its callers", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller, discovery } = setup([gate.promise]);
    const running = controller.refresh();
    const a = controller.refreshAfterChange();
    const b = controller.refreshAfterChange();
    gate.resolve({ clusters: [], accounts: [] });
    await Promise.all([running, a, b]);
    expect(discovery.refresh).toHaveBeenCalledTimes(2);
  });

  it("reports a failed refresh in the status and rejects", async () => {
    const { controller } = setup([Promise.reject(new Error("ARM GET /tenants failed: 500"))]);
    await expect(controller.refresh()).rejects.toThrow("500");
    expect(controller.status()).toMatchObject({ refreshing: false, error: "ARM GET /tenants failed: 500" });
  });

  it("removes orphan kubeconfig files after every refresh", async () => {
    const { controller, files, writer } = setup([{ clusters: [cluster("k1")], accounts: [account("a")] }]);
    files.push({ tenantId: "t1", clusterKey: "k1" }, { tenantId: "t9", clusterKey: "gone" });
    await controller.refresh();
    expect(writer.remove).toHaveBeenCalledTimes(1);
    expect(writer.remove).toHaveBeenCalledWith("t9", "gone");
  });

  it("removes a file of a stored cluster key under another tenant", async () => {
    const { controller, files, writer } = setup([{ clusters: [cluster("k1")], accounts: [account("a")] }]);
    files.push({ tenantId: "t1", clusterKey: "k1" }, { tenantId: "t2", clusterKey: "k1" });
    await controller.refresh();
    expect(writer.remove).toHaveBeenCalledTimes(1);
    expect(writer.remove).toHaveBeenCalledWith("t2", "k1");
  });

  it("keeps the file of a stored cluster whose tenant differs only in case on a case-insensitive file system", async () => {
    const lower = "abcdef00-0000-0000-0000-000000000000";
    for (const platform of ["darwin", "win32"] as const) {
      const { controller, store, files, writer } = setup([], platform);
      store.clusters = { k1: cluster("k1", lower) };
      files.push({ tenantId: lower.toUpperCase(), clusterKey: "k1" });
      await controller.cleanupOrphans();
      expect(writer.remove).not.toHaveBeenCalled();
    }
  });

  it("removes that file on a case-sensitive file system", async () => {
    const lower = "abcdef00-0000-0000-0000-000000000000";
    const { controller, store, files, writer } = setup([], "linux");
    store.clusters = { k1: cluster("k1", lower) };
    files.push({ tenantId: lower.toUpperCase(), clusterKey: "k1" });
    await controller.cleanupOrphans();
    expect(writer.remove).toHaveBeenCalledWith(lower.toUpperCase(), "k1");
  });

  it("applyAll applies the stored clusters and then removes orphans", async () => {
    const { controller, store, files, calls } = setup();
    store.clusters = { k1: cluster("k1") };
    files.push({ tenantId: "t1", clusterKey: "old" });
    await controller.applyAll();
    expect(calls).toEqual(["apply:k1", "remove:old"]);
  });
});

describe("AksController.exclusive", () => {
  it("discards an in-flight refresh that finishes after an exclusive task", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller, store, catalog } = setup([gate.promise]);
    const running = controller.refresh();
    const order: string[] = [];
    const task = controller.exclusive(async () => {
      order.push("task");
      store.setClusters({});
      controller.update({ accounts: [] });
    });
    // The task waits for the run that is already executing.
    await Promise.resolve();
    expect(order).toEqual([]);
    gate.resolve({ clusters: [cluster("ghost")], accounts: [account("a")] });
    await Promise.all([running, task]);
    expect(order).toEqual(["task"]);
    expect(store.clusters).toEqual({});
    expect(store.setClusters).toHaveBeenCalledTimes(1);
    expect(catalog.apply).not.toHaveBeenCalled();
    expect(controller.status()).toMatchObject({ accounts: [], refreshing: false });
  });

  it("holds refreshes requested during the task until it is done, then runs them", async () => {
    const { controller, discovery } = setup([{ clusters: [], accounts: [] }]);
    let finish!: () => void;
    const task = controller.exclusive(() => new Promise<void>((r) => (finish = r)));
    await Promise.resolve();
    const refresh = controller.refresh();
    const after = controller.refreshAfterChange();
    await new Promise((r) => setTimeout(r, 5));
    expect(discovery.refresh).not.toHaveBeenCalled();
    finish();
    await Promise.all([task, refresh, after]);
    expect(discovery.refresh).toHaveBeenCalled();
  });

  it("waits for a failing in-flight refresh and runs the task anyway", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller } = setup([gate.promise]);
    const running = controller.refresh().catch(() => "failed");
    const task = controller.exclusive(async () => "done");
    gate.reject(new Error("offline"));
    await expect(task).resolves.toBe("done");
    await expect(running).resolves.toBe("failed");
  });

  it("does not show the error of a run that an exclusive task overtook", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller } = setup([gate.promise]);
    const running = controller.refresh().catch(() => "failed");
    const task = controller.exclusive(async () => undefined);
    gate.reject(new Error("ARM GET /tenants failed: 503"));
    await task;
    await running;
    expect(controller.status()).toMatchObject({ refreshing: false });
    expect(controller.status().error).toBeUndefined();
  });

  it("runs exclusive tasks one after another and releases after a rejection", async () => {
    const { controller } = setup();
    const order: string[] = [];
    const first = controller.exclusive(async () => {
      order.push("first");
      throw new Error("boom");
    });
    const second = controller.exclusive(async () => {
      order.push("second");
    });
    await expect(first).rejects.toThrow("boom");
    await second;
    expect(order).toEqual(["first", "second"]);
    await controller.refresh();
  });
});

describe("AksController.needsSignIn", () => {
  it("is true for an account or a tenant that needs sign-in, and false for an error", () => {
    const { controller } = setup();
    controller.update({
      accounts: [
        { ...account("a"), state: "needs-sign-in" },
        account("b", [
          { tenantId: "t1", displayName: "T1", state: "needs-sign-in" },
          { tenantId: "t2", displayName: "T2", state: "error", error: "x" },
        ]),
        { ...account("c"), state: "error" },
      ],
    });
    expect(controller.needsSignIn("a", "t9")).toBe(true);
    expect(controller.needsSignIn("b", "t1")).toBe(true);
    expect(controller.needsSignIn("b", "t2")).toBe(false);
    expect(controller.needsSignIn("c", "t1")).toBe(false);
    expect(controller.needsSignIn("unknown", "t1")).toBe(false);
  });
});

describe("AksController.dropAccount", () => {
  it("removes the account from the status", async () => {
    const { controller } = setup([{ clusters: [], accounts: [account("a"), account("b")] }]);
    await controller.refresh();
    controller.dropAccount("a");
    expect(controller.status().accounts.map((a) => a.accountId)).toEqual(["b"]);
  });
});

describe("AksController status", () => {
  it("marks a tenant as needing sign-in, or the account when the tenant is unknown", async () => {
    const tenants = [{ tenantId: "t1", displayName: "T1", state: "ok" as const }];
    const { controller } = setup([{ clusters: [], accounts: [account("a", tenants), account("b")] }]);
    await controller.refresh();
    const changes = vi.fn();
    controller.onChange(changes);
    controller.markNeedsSignIn("a", "t1");
    controller.markNeedsSignIn("b", "t-unknown");
    const s = controller.status();
    expect(s.accounts[0].state).toBe("ok");
    expect(s.accounts[0].tenants[0].state).toBe("needs-sign-in");
    expect(s.accounts[1].state).toBe("needs-sign-in");
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it("returns copies, so callers cannot change the state", async () => {
    const { controller } = setup([{ clusters: [], accounts: [account("a")] }]);
    await controller.refresh();
    controller.status().accounts[0].state = "error";
    expect(controller.status().accounts[0].state).toBe("ok");
  });

  it("seeds accounts and usernames before the first refresh", () => {
    const { controller } = setup();
    controller.seedAccounts([{ accountId: "a", username: "a@example.com", homeTenantId: "h" }]);
    expect(controller.usernameOf("a")).toBe("a@example.com");
    expect(controller.status().accounts).toEqual([account("a")]);
  });

  it("a listener that throws does not break updates", () => {
    const { controller } = setup();
    controller.onChange(() => {
      throw new Error("renderer gone");
    });
    expect(() => controller.update({ notice: "x" })).not.toThrow();
    expect(controller.status().notice).toBe("x");
  });
});

describe("AksController.showSignedIn", () => {
  const info = (id: string) => ({ accountId: id, username: `${id}@example.com`, homeTenantId: "h" });

  it("shows a new account at once, marked as being listed, until a refresh lists it", async () => {
    const { controller } = setup([{ clusters: [], accounts: [account("a"), account("b")] }]);
    controller.seedAccounts([info("a")]);
    const seen: string[][] = [];
    controller.onChange((s) => seen.push(s.accounts.map((a) => `${a.accountId}${a.listing ? "*" : ""}`)));
    controller.showSignedIn(info("b"));
    expect(seen).toEqual([["a", "b*"]]);
    expect(controller.usernameOf("b")).toBe("b@example.com");
    await controller.refreshAfterChange();
    expect(controller.status().accounts).toEqual([account("a"), account("b")]);
  });

  it("marks an account already shown as being listed and keeps its tenants", () => {
    const tenants = [{ tenantId: "t1", displayName: "T1", state: "needs-sign-in" as const }];
    const { controller } = setup();
    controller.update({ accounts: [account("a", tenants)] });
    controller.showSignedIn(info("a"));
    expect(controller.status().accounts).toEqual([{ ...account("a", tenants), listing: true }]);
  });

  it("keeps the account through a refresh that began before the sign-in, until the next one lists it", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller } = setup([gate.promise, { clusters: [], accounts: [account("a"), account("b")] }]);
    const running = controller.refresh();
    controller.showSignedIn(info("b"));
    const after = controller.refreshAfterChange();
    gate.resolve({ clusters: [], accounts: [account("a")] });
    await running;
    expect(controller.status().accounts).toEqual([account("a"), { ...account("b"), listing: true }]);
    await after;
    expect(controller.status().accounts).toEqual([account("a"), account("b")]);
  });

  it("stops marking the account as being listed when the refresh fails, and keeps showing it", async () => {
    const { controller } = setup([Promise.reject(new Error("ARM down"))]);
    controller.showSignedIn(info("b"));
    await expect(controller.refreshAfterChange()).rejects.toThrow("ARM down");
    expect(controller.status().accounts).toEqual([account("b")]);
  });

  it("does not bring back a dropped account", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller } = setup([gate.promise]);
    const running = controller.refresh();
    controller.showSignedIn(info("b"));
    controller.dropAccount("b");
    gate.resolve({ clusters: [], accounts: [] });
    await running;
    expect(controller.status().accounts).toEqual([]);
  });
});

describe("errorMessage", () => {
  it("passes plain messages and caps their length", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("not an error")).toBe("Unexpected error");
    expect(errorMessage(new Error("x".repeat(1000))).length).toBeLessThanOrEqual(300);
  });
});

describe("AksController vanished clusters", () => {
  it("forgets the admin cache of clusters that vanish in a normal refresh", async () => {
    const { controller, removedClusters } = setup([
      { clusters: [cluster("k1"), cluster("k2")], accounts: [account("a")] },
      { clusters: [cluster("k2")], accounts: [account("a")] },
    ]);
    await controller.refresh();
    expect(removedClusters).toEqual([]);
    await controller.refresh();
    expect(removedClusters).toEqual([["k1"]]);
  });

  it("forgets the admin cache of a cluster an account no longer sees, though others still do", async () => {
    const both = { ...cluster("k1"), accountIds: ["a", "b"] };
    const { controller, removedClusters } = setup([
      { clusters: [both, cluster("k2")], accounts: [account("a"), account("b")] },
      { clusters: [{ ...both, accountIds: ["b"] }, cluster("k2")], accounts: [account("a"), account("b")] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(removedClusters).toEqual([["k1"]]);
  });

  it("keeps the admin cache when accounts are only reordered or added", async () => {
    const { controller, onClustersRemoved } = setup([
      { clusters: [{ ...cluster("k1"), accountIds: ["a", "b"] }], accounts: [account("a"), account("b")] },
      { clusters: [{ ...cluster("k1"), accountIds: ["b", "a"] }], accounts: [account("a"), account("b")] },
      { clusters: [{ ...cluster("k1"), accountIds: ["b", "a", "c"] }], accounts: [account("a"), account("b")] },
    ]);
    await controller.refresh();
    await controller.refresh();
    await controller.refresh();
    expect(onClustersRemoved).not.toHaveBeenCalled();
  });

  it("does not forget anything when no cluster vanished", async () => {
    const { controller, onClustersRemoved } = setup([
      { clusters: [cluster("k1")], accounts: [account("a")] },
      { clusters: [cluster("k1")], accounts: [account("a")] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(onClustersRemoved).not.toHaveBeenCalled();
  });
});

describe("AksController incomplete listings", () => {
  const withAccounts = (key: string, accountIds: string[], tenantId = "t1"): AksCluster => ({
    ...cluster(key, tenantId),
    accountIds,
  });

  it("keeps the clusters of a tenant whose listing failed, and their admin cache", async () => {
    const { controller, store, onClustersRemoved, catalog } = setup([
      { clusters: [cluster("k1", "t1"), cluster("k2", "t2")], accounts: [account("a")] },
      { clusters: [cluster("k1", "t1")], accounts: [account("a")], incomplete: [{ accountId: "a", tenantId: "t2" }] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(Object.keys(store.clusters).sort()).toEqual(["k1", "k2"]);
    expect(onClustersRemoved).not.toHaveBeenCalled();
    expect(catalog.apply).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ key: "k2" })]));
  });

  it("keeps every cluster of an account whose tenant listing failed", async () => {
    const { controller, store, onClustersRemoved } = setup([
      { clusters: [cluster("k1", "t1"), cluster("k2", "t2")], accounts: [account("a")] },
      { clusters: [], accounts: [account("a")], incomplete: [{ accountId: "a" }] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(Object.keys(store.clusters).sort()).toEqual(["k1", "k2"]);
    expect(onClustersRemoved).not.toHaveBeenCalled();
  });

  it("keeps a failed account on a cluster another account lists, after the listing account", async () => {
    const { controller, store } = setup([
      { clusters: [withAccounts("k1", ["a", "b"])], accounts: [account("a"), account("b")] },
      {
        clusters: [withAccounts("k1", ["b"])],
        accounts: [account("a"), account("b")],
        incomplete: [{ accountId: "a" }],
      },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(store.clusters.k1.accountIds).toEqual(["b", "a"]);
    expect(selectAccount(store.clusters.k1)).toBe("b");
  });

  it("keeps the stored order when no listing failed", async () => {
    const { controller, store } = setup([
      { clusters: [withAccounts("k1", ["a", "b"])], accounts: [account("a"), account("b")] },
      { clusters: [withAccounts("k1", ["a", "b"])], accounts: [account("a"), account("b")], incomplete: [] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(store.clusters.k1.accountIds).toEqual(["a", "b"]);
  });

  it("keeps a gap account first when it listed the cluster anyway", async () => {
    const { controller, store } = setup([
      { clusters: [withAccounts("k1", ["a", "b"], "t1")], accounts: [account("a"), account("b")] },
      {
        clusters: [withAccounts("k1", ["a", "b"], "t1")],
        accounts: [account("a"), account("b")],
        incomplete: [{ accountId: "a", tenantId: "t1" }],
      },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(store.clusters.k1.accountIds).toEqual(["a", "b"]);
  });

  it("still drops a cluster of a failed scope that only accounts which did list it saw", async () => {
    const { controller, store, removedClusters } = setup([
      { clusters: [withAccounts("k1", ["b"], "t2")], accounts: [account("a"), account("b")] },
      { clusters: [], accounts: [account("a"), account("b")], incomplete: [{ accountId: "a", tenantId: "t2" }] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(store.clusters).toEqual({});
    expect(removedClusters).toEqual([["k1"]]);
  });

  it("keeps only the failed subscription of a tenant", async () => {
    const other = { ...cluster("k2"), subscriptionId: "s2" };
    const { controller, store, removedClusters } = setup([
      { clusters: [cluster("k1"), other], accounts: [account("a")] },
      { clusters: [], accounts: [account("a")], incomplete: [{ accountId: "a", tenantId: "t1", subscriptionId: "s" }] },
    ]);
    await controller.refresh();
    await controller.refresh();
    expect(Object.keys(store.clusters)).toEqual(["k1"]);
    expect(removedClusters).toEqual([["k2"]]);
  });
});

describe("AksController.forgetClusters", () => {
  it("removes stored clusters, their files and their admin cache when no account is signed in", async () => {
    const { controller, store, files, calls, removedClusters } = setup();
    store.clusters = { k1: cluster("k1"), k2: cluster("k2") };
    files.push({ tenantId: "t1", clusterKey: "k1" }, { tenantId: "t1", clusterKey: "k2" });
    await controller.forgetClusters();
    expect(store.clusters).toEqual({});
    expect(files).toEqual([]);
    expect(calls).toEqual(["apply:", "remove:k1", "remove:k2", "forget:k1,k2"]);
    expect(removedClusters).toEqual([["k1", "k2"]]);
  });

  it("still applies the empty catalog when nothing was stored", async () => {
    const { controller, calls, onClustersRemoved } = setup();
    await controller.forgetClusters();
    expect(calls).toEqual(["apply:"]);
    expect(onClustersRemoved).not.toHaveBeenCalled();
  });
});

describe("AksController admin caches when the catalog apply fails", () => {
  it("still forgets the admin cache of vanished clusters in a refresh", async () => {
    const { controller, catalog, removedClusters } = setup([
      { clusters: [cluster("k1"), cluster("k2")], accounts: [account("a")] },
      { clusters: [cluster("k2")], accounts: [account("a")] },
    ]);
    await controller.refresh();
    catalog.apply.mockRejectedValueOnce(new Error("Credential endpoint is not running"));
    await expect(controller.refresh()).rejects.toThrow("Credential endpoint is not running");
    expect(removedClusters).toEqual([["k1"]]);
  });

  it("still forgets the admin cache in forgetClusters", async () => {
    const { controller, store, catalog, removedClusters } = setup();
    store.clusters = { k1: cluster("k1") };
    catalog.apply.mockRejectedValueOnce(new Error("disk full"));
    await expect(controller.forgetClusters()).rejects.toThrow("disk full");
    expect(removedClusters).toEqual([["k1"]]);
  });
});

describe("AksController.dispose", () => {
  it("starts no refresh after dispose", async () => {
    const { controller, discovery } = setup([{ clusters: [cluster("k1")], accounts: [] }]);
    controller.dispose();
    await controller.refresh();
    await controller.refreshAfterChange();
    expect(discovery.refresh).not.toHaveBeenCalled();
  });

  it("leaves store, catalog and files alone in applyAll and forgetClusters after dispose", async () => {
    const { controller, store, catalog, writer, files, onClustersRemoved } = setup();
    store.clusters = { k1: cluster("k1") };
    files.push({ tenantId: "t1", clusterKey: "orphan" });
    controller.dispose();
    await controller.applyAll();
    await controller.forgetClusters();
    expect(store.clusters).toEqual({ k1: cluster("k1") });
    expect(catalog.apply).not.toHaveBeenCalled();
    expect(writer.remove).not.toHaveBeenCalled();
    expect(onClustersRemoved).not.toHaveBeenCalled();
  });

  it("drops the results of a run that finishes after dispose", async () => {
    const gate = deferred<DiscoveryResult>();
    const { controller, store, catalog } = setup([gate.promise]);
    const running = controller.refresh();
    await Promise.resolve();
    controller.dispose();
    gate.resolve({ clusters: [cluster("late")], accounts: [account("a")] });
    await running;
    expect(store.setClusters).not.toHaveBeenCalled();
    expect(catalog.apply).not.toHaveBeenCalled();
  });
});
