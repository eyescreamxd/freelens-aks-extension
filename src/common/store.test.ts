import { Common } from "@freelensapp/extensions";
import { describe, expect, it, vi } from "vitest";
import { toAksCluster } from "../main/arm-client";
import { type AksCluster, AZURE_CLI_CLIENT_ID } from "./model";
import { AksStore } from "./store";

const KEY = "a".repeat(64);
const OTHER = "b".repeat(64);
const TENANT = "11111111-2222-3333-4444-555555555555";
const CA = "Q0E=";

function cluster(key: string, extra: Partial<AksCluster> = {}): AksCluster {
  return {
    key,
    resourceId: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
    name: "c",
    tenantId: TENANT,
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
    fqdn: "c.hcp.westeurope.azmk8s.io",
    privateFqdn: "c.privatelink.westeurope.azmk8s.io",
    accountIds: ["a"],
    ...extra,
  };
}

const loaded = (data: Record<string, unknown>): AksStore => {
  const s = new AksStore();
  s.fromStore(data);
  return s;
};

describe("AksStore", () => {
  it("has the documented defaults", () => {
    const s = new AksStore();
    expect(s.toJSON()).toEqual({
      clientId: AZURE_CLI_CLIENT_ID,
      concurrency: 4,
      accountOrder: [],
      endpointId: undefined,
      clusters: {},
      overrides: {},
      clusterInfo: {},
      lastRefresh: undefined,
    });
  });

  it("round-trips through fromStore/toJSON and mutators", () => {
    const s = new AksStore();
    s.setAccountOrder(["a"]);
    s.setEndpointId("0123456789abcdef");
    s.setClusters({ [KEY]: cluster(KEY) });
    s.setInfo(KEY, {
      endpoints: { public: { server: "https://c.hcp.westeurope.azmk8s.io:443", certificateAuthorityData: CA } },
    });
    s.setOverrides(KEY, { mode: "admin" });
    s.setLastRefresh("2026-11-17T00:00:00Z");
    const json = s.toJSON();
    const t = new AksStore();
    t.fromStore(json);
    expect(t.toJSON()).toEqual(json);
    s.setOverrides(KEY, undefined);
    expect(s.overrides).toEqual({});
  });

  it("drops the cached info of clusters a new list no longer has", () => {
    const s = new AksStore();
    s.setClusters({ [KEY]: cluster(KEY), [OTHER]: cluster(OTHER) });
    s.setInfo(KEY, { endpoints: {}, error: "no access" });
    s.setInfo(OTHER, { endpoints: {}, error: "no access" });
    s.setClusters({ [OTHER]: cluster(OTHER) });
    expect(Object.keys(s.clusterInfo)).toEqual([OTHER]);
  });

  it("drops the overrides of clusters a new list no longer has, and all of them with the last sign-out", () => {
    const s = new AksStore();
    s.setClusters({ [KEY]: cluster(KEY), [OTHER]: cluster(OTHER) });
    s.setOverrides(KEY, { mode: "admin" });
    s.setOverrides(OTHER, { server: "private" });
    s.setClusters({ [OTHER]: cluster(OTHER) });
    expect(s.overrides).toEqual({ [OTHER]: { server: "private" } });
    s.setClusters({});
    expect(s.overrides).toEqual({});
  });
});

describe("AksStore load checks", () => {
  it("clamps a stored concurrency that is out of range or not a number", () => {
    expect(loaded({ concurrency: Number.NaN }).concurrency).toBe(4);
    expect(loaded({ concurrency: 99 }).concurrency).toBe(16);
  });

  it.each(["0123456789ABCDEF", "0123", "../../etc", 5, null])("drops the endpoint ID %s", (endpointId) => {
    expect(loaded({ endpointId }).endpointId).toBeUndefined();
  });

  it("stores a cluster's tenant ID in lowercase", () => {
    const upper = "ABCDEF00-0000-0000-0000-000000000000";
    expect(loaded({ clusters: { [KEY]: cluster(KEY, { tenantId: upper }) } }).clusters[KEY].tenantId).toBe(
      upper.toLowerCase(),
    );
  });

  it("keeps a valid endpoint ID", () => {
    expect(loaded({ endpointId: "0123456789abcdef" }).endpointId).toBe("0123456789abcdef");
  });

  it.each([
    ["a key that is not 64 hex", { k: { ...cluster("k") } }],
    ["a key that differs from the entry's", { [KEY]: cluster(OTHER) }],
    ["a tenant that is not a GUID", { [KEY]: cluster(KEY, { tenantId: "../x" }) }],
    ["an fqdn that is not a host name", { [KEY]: cluster(KEY, { fqdn: "evil.example/x" }) }],
    ["no accounts", { [KEY]: cluster(KEY, { accountIds: [] }) }],
    ["a missing field", { [KEY]: { ...cluster(KEY), resourceGroup: undefined } }],
    ["an unknown power state", { [KEY]: { ...cluster(KEY), powerState: "On" } }],
    ["not an object", { [KEY]: "x" }],
  ])("drops a cluster with %s", (_name, clusters) => {
    expect(loaded({ clusters }).clusters).toEqual({});
  });

  it("keeps a cluster whose display names are missing, with empty strings", () => {
    const { tenantName: _t, name: _n, ...rest } = cluster(KEY);
    const s = loaded({ clusters: { [KEY]: rest } });
    expect(s.clusters[KEY]).toMatchObject({ tenantName: "", name: "" });
  });

  it("still drops a cluster without a resource ID", () => {
    const { resourceId: _r, ...rest } = cluster(KEY);
    expect(loaded({ clusters: { [KEY]: rest } }).clusters).toEqual({});
  });

  it("keeps a discovered cluster of a tenant without a display name across a save and load", () => {
    const discovered = toAksCluster(
      { tenantId: TENANT },
      { subscriptionId: "s", tenantId: TENANT, state: "Enabled" },
      {
        id: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
        name: "c",
        location: "westeurope",
        properties: { fqdn: "c.hcp.westeurope.azmk8s.io" },
      },
      KEY,
      "a",
    );
    const s = loaded({ clusters: JSON.parse(JSON.stringify({ [KEY]: discovered })) });
    expect(Object.keys(s.clusters)).toEqual([KEY]);
  });

  const info = (server: string, certificateAuthorityData = CA) => ({
    endpoints: { public: { server, certificateAuthorityData } },
  });

  it("keeps https endpoints on the cluster's own hosts", () => {
    const s = loaded({
      clusters: { [KEY]: cluster(KEY) },
      clusterInfo: {
        [KEY]: {
          endpoints: {
            public: { server: "https://C.hcp.westeurope.azmk8s.io:443", certificateAuthorityData: CA },
            private: { server: "https://c.privatelink.westeurope.azmk8s.io:443", certificateAuthorityData: CA },
          },
        },
      },
    });
    expect(Object.keys(s.clusterInfo[KEY].endpoints)).toEqual(["public", "private"]);
  });

  it.each([
    ["an http server", info("http://c.hcp.westeurope.azmk8s.io:443")],
    ["another host", info("https://evil.example:443")],
    ["userinfo", info("https://u:p@c.hcp.westeurope.azmk8s.io:443")],
    ["a path", info("https://c.hcp.westeurope.azmk8s.io:443/x")],
    ["no CA", info("https://c.hcp.westeurope.azmk8s.io:443", "")],
    ["no URL", info("not a url")],
  ])("drops cluster info whose only endpoint has %s, so it is fetched again", (_name, entry) => {
    expect(loaded({ clusters: { [KEY]: cluster(KEY) }, clusterInfo: { [KEY]: entry } }).clusterInfo).toEqual({});
  });

  it("keeps an info error, bounded, and drops info of clusters not stored", () => {
    const s = loaded({
      clusters: { [KEY]: cluster(KEY) },
      clusterInfo: { [KEY]: { endpoints: {}, error: "x".repeat(1000) }, [OTHER]: { endpoints: {}, error: "e" } },
    });
    expect(Object.keys(s.clusterInfo)).toEqual([KEY]);
    expect(s.clusterInfo[KEY].error).toHaveLength(300);
  });

  it("keeps a failed fetch retryable, and drops a retry flag that is not true", () => {
    const s = loaded({
      clusters: { [KEY]: cluster(KEY), [OTHER]: cluster(OTHER) },
      clusterInfo: {
        [KEY]: { endpoints: {}, error: "ARM POST x failed: 400", retry: true },
        [OTHER]: { endpoints: {}, error: "no access", retry: "yes" },
      },
    });
    expect(s.clusterInfo[KEY]).toEqual({ endpoints: {}, error: "ARM POST x failed: 400", retry: true });
    expect(s.clusterInfo[OTHER]).toEqual({ endpoints: {}, error: "no access" });
  });

  it("keeps only the valid override fields of listed clusters", () => {
    const s = loaded({
      clusters: { [KEY]: cluster(KEY), [OTHER]: cluster(OTHER) },
      overrides: {
        [KEY]: { mode: "admin", server: "nowhere", accountId: 5, extra: true },
        [OTHER]: { mode: "root" },
        ["c".repeat(64)]: { mode: "admin" },
        __proto__: { mode: "admin" },
      },
    });
    expect(s.overrides).toEqual({ [KEY]: { mode: "admin" } });
    expect(Object.getPrototypeOf(s.overrides)).toBe(Object.prototype);
    expect(loaded({ clusters: { [KEY]: cluster(KEY) }, overrides: ["x"] }).overrides).toEqual({});
  });

  it("warns with counts only when the load drops stored clusters or their info", () => {
    const warn = vi.mocked(Common.logger.warn);
    warn.mockClear();
    loaded({
      clusters: { [KEY]: cluster(KEY), [OTHER]: { ...cluster(OTHER), resourceId: 5 } },
      clusterInfo: {
        [KEY]: { endpoints: { public: { server: "https://evil.example:443", certificateAuthorityData: CA } } },
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[AKS-CONNECTOR]: the store file had entries that failed its checks and were dropped: 1 of 2 clusters, 1 of 1 cluster infos",
    );
    warn.mockClear();
    loaded({ clusters: { [KEY]: cluster(KEY) }, overrides: { [KEY]: { mode: "root" } } });
    expect(warn).toHaveBeenCalledWith(
      "[AKS-CONNECTOR]: the store file had entries that failed its checks and were dropped: 1 of 1 cluster overrides",
    );
    warn.mockClear();
    loaded({ clusters: { [KEY]: cluster(KEY) }, overrides: { [OTHER]: { mode: "admin" } } });
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips without a warning the info of a cluster not listed yet, which discovery stores before the refresh", () => {
    const warn = vi.mocked(Common.logger.warn);
    warn.mockClear();
    const s = loaded({
      clusters: { [KEY]: cluster(KEY) },
      clusterInfo: { [KEY]: { endpoints: {}, error: "e" }, [OTHER]: { endpoints: {}, error: "e" } },
    });
    expect(Object.keys(s.clusterInfo)).toEqual([KEY]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("drops account order entries that are not strings", () => {
    expect(loaded({ accountOrder: ["a", 5, null, "b"] }).accountOrder).toEqual(["a", "b"]);
    expect(loaded({ accountOrder: "a" }).accountOrder).toEqual([]);
  });
});

describe("AksStore sync to the other process", () => {
  it("serializes to a model that survives structured clone, which the host's IPC uses", () => {
    const s = new AksStore();
    s.setAccountOrder(["a"]);
    s.setClusters({ [KEY]: cluster(KEY) });
    s.setInfo(KEY, {
      endpoints: { public: { server: "https://c.hcp.westeurope.azmk8s.io:443", certificateAuthorityData: CA } },
    });
    s.setOverrides(KEY, { mode: "admin" });
    const model = s.toJSON();
    expect(() => structuredClone(model)).not.toThrow();
    // What the other process loads from the message is what this one holds.
    expect(loaded(structuredClone(model) as unknown as Record<string, unknown>).toJSON()).toEqual(model);
  });

  it("leaves unset fields out, since the host's file store throws on an undefined value", () => {
    const model = new AksStore().toJSON();
    expect(Object.values(model)).not.toContain(undefined);
    expect(model).not.toHaveProperty("endpointId");
    expect(model).not.toHaveProperty("lastRefresh");
  });
});

describe("AksStore after an uninstall removed its file", () => {
  it("loads defaults for every field, which is what a new install reads from the missing file", () => {
    const s = loaded({ accountOrder: ["a"], clientId: "x", concurrency: 2, endpointId: "0123456789abcdef" });
    s.setLastRefresh("2026-11-17T00:00:00Z");
    s.fromStore({});
    const model = s.toJSON();
    expect(model).not.toHaveProperty("endpointId");
    expect(model).not.toHaveProperty("lastRefresh");
    expect(model).toEqual(new AksStore().toJSON());
    expect(s.clientId).toBe(AZURE_CLI_CLIENT_ID);
  });
});
