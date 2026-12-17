import { describe, expect, it, vi } from "vitest";
import { ArmError, type ArmManagedCluster, type ArmSubscription, type ArmTenant } from "./arm-client";
import { NeedsSignInError } from "./auth";
import { DiscoveryService } from "./discovery";

import type { ClusterInfo, ClusterOverrides } from "../common/model";

const G1 = "11111111-1111-1111-1111-111111111111";
const G2 = "22222222-2222-2222-2222-222222222222";

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
const kubeconfig = (server: string): string =>
  b64(
    JSON.stringify({
      clusters: [{ name: "c", cluster: { server, "certificate-authority-data": "Q0E=" } }],
      users: [{ name: "u", user: { "client-key-data": b64("KEY"), token: "SECRET-TOKEN" } }],
    }),
  );

function mc(sub: string, rg: string, name: string, props: Record<string, unknown> = {}): ArmManagedCluster {
  return {
    id: `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.ContainerService/managedClusters/${name}`,
    name,
    location: "westeurope",
    properties: { fqdn: `${name}.hcp.example.io`, aadProfile: { managed: true }, ...props },
  };
}

interface FakeData {
  tenants: ArmTenant[];
  subs?: Record<string, ArmSubscription[] | Error>;
  clusters?: Record<string, ArmManagedCluster[] | Error>;
  tenantsError?: Error;
}

type CredFn = (resourceId: string) => Promise<string>;

/** The public server of a cluster made by `mc`: its fqdn. */
const serverOf = (resourceId: string): string => `https://${resourceId.split("/").pop()}.hcp.example.io:443`;
const A_SERVER = "https://a.hcp.example.io:443";

function fakeArm(d: FakeData, cred: { user?: CredFn; admin?: CredFn } = {}) {
  return {
    listTenants: vi.fn(async () => {
      if (d.tenantsError) throw d.tenantsError;
      return d.tenants;
    }),
    listSubscriptions: vi.fn(async (t: string) => {
      const v = d.subs?.[t] ?? [];
      if (v instanceof Error) throw v;
      return v;
    }),
    listManagedClusters: vi.fn(async (_t: string, s: string) => {
      const v = d.clusters?.[s] ?? [];
      if (v instanceof Error) throw v;
      return v;
    }),
    listUserCredential: vi.fn(async (_t: string, id: string, _kind: string) =>
      cred.user ? cred.user(id) : kubeconfig(serverOf(id)),
    ),
    listAdminCredential: vi.fn(async (_t: string, id: string, _kind: string) =>
      cred.admin ? cred.admin(id) : kubeconfig(serverOf(id)),
    ),
  };
}

type Arm = ReturnType<typeof fakeArm>;

function setup(arms: Record<string, Arm>, opts: { concurrency?: number; overrides?: ClusterOverrides } = {}) {
  const log = vi.fn((_message: string) => undefined);
  const info: Record<string, ClusterInfo> = {};
  const setInfo = vi.fn((k: string, v: ClusterInfo) => {
    info[k] = v;
  });
  const svc = new DiscoveryService({
    accounts: async () => Object.keys(arms).map((id) => ({ accountId: id, username: `${id}@x`, homeTenantId: "h" })),
    armFor: (id) => arms[id] as never,
    clusterKey: (rid) => `key:${rid.toLowerCase()}`,
    concurrency: opts.concurrency ?? 4,
    getInfo: (k) => info[k],
    setInfo,
    getOverrides: () => opts.overrides,
    log,
  });
  return { svc, info, setInfo, log };
}

const T1: ArmTenant = { tenantId: G1, displayName: "Tenant 1" };
const T2: ArmTenant = { tenantId: G2, displayName: "Tenant 2" };
const sub = (tenantId: string, id: string): ArmSubscription => ({
  subscriptionId: id,
  displayName: `Sub ${id}`,
  tenantId,
  state: "Enabled",
});
const forbidden = async (): Promise<string> => {
  throw new ArmError("forbidden", 403);
};

describe("DiscoveryService incomplete scopes", () => {
  it("reports the account, tenant and subscription listings that failed, but not a denied subscription", async () => {
    const a = fakeArm({ tenants: [], tenantsError: new ArmError("unavailable", 503) });
    const b = fakeArm({
      tenants: [T1, T2],
      subs: { [G1]: [sub(G1, "s1"), sub(G1, "s2"), sub(G1, "s3")], [G2]: new NeedsSignInError({ tenantId: G2 }) },
      clusters: { s1: [mc("s1", "rg", "x")], s2: new ArmError("busy", 503), s3: new ArmError("forbidden", 403) },
    });
    const r = await setup({ a, b }).svc.refresh();
    expect(r.incomplete).toEqual([
      { accountId: "a" },
      { accountId: "b", tenantId: G1, subscriptionId: "s2" },
      { accountId: "b", tenantId: G2 },
    ]);
  });

  it("reports nothing when every listing succeeded", async () => {
    const a = fakeArm({ tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "x")] } });
    expect((await setup({ a }).svc.refresh()).incomplete).toEqual([]);
  });
});

describe("DiscoveryService", () => {
  it("marks a tenant needs-sign-in when listSubscriptions asks for it and keeps other tenants", async () => {
    const arm = fakeArm({
      tenants: [T1, T2],
      subs: { [G1]: [sub(G1, "s1")], [G2]: new NeedsSignInError({ tenantId: G2 }) },
      clusters: { s1: [mc("s1", "rg", "a")] },
    });
    const r = await setup({ a: arm }).svc.refresh();
    expect(r.clusters.map((c) => c.name)).toEqual(["a"]);
    expect(r.accounts[0].tenants.map((t) => [t.tenantId, t.state])).toEqual([
      [G1, "ok"],
      [G2, "needs-sign-in"],
    ]);
    expect(r.accounts[0].state).toBe("ok");
  });

  it("collects clusters of two accounts, each with its own accountIds", async () => {
    const a = fakeArm({ tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "a")] } });
    const b = fakeArm({ tenants: [T2], subs: { [G2]: [sub(G2, "s2")] }, clusters: { s2: [mc("s2", "rg", "b")] } });
    const r = await setup({ a, b }).svc.refresh();
    expect(r.clusters.map((c) => [c.name, c.accountIds])).toEqual([
      ["a", ["a"]],
      ["b", ["b"]],
    ]);
  });

  it("merges a cluster seen by two accounts and fetches its credential once, as the first account", async () => {
    const data: FakeData = { tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "a")] } };
    const a = fakeArm(data);
    const b = fakeArm(data);
    const r = await setup({ a, b }).svc.refresh();
    expect(r.clusters).toHaveLength(1);
    expect(r.clusters[0].accountIds).toEqual(["a", "b"]);
    expect(a.listUserCredential).toHaveBeenCalledTimes(1);
    expect(b.listUserCredential).not.toHaveBeenCalled();
  });

  it("fetches the credential as the account chosen for the cluster, in a refresh and a config refresh", async () => {
    const data: FakeData = { tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "a")] } };
    const a = fakeArm(data);
    const b = fakeArm(data);
    const { svc } = setup({ a, b }, { overrides: { accountId: "b" } });
    const r = await svc.refresh();
    expect(b.listUserCredential).toHaveBeenCalledTimes(1);
    await svc.refreshClusterConfig(r.clusters[0]);
    expect(b.listUserCredential).toHaveBeenCalledTimes(2);
    expect(a.listUserCredential).not.toHaveBeenCalled();
  });

  it("keeps the clusters of account b when account a needs sign-in", async () => {
    const a = fakeArm({ tenants: [], tenantsError: new NeedsSignInError({ accountId: "a" }) });
    const b = fakeArm({ tenants: [T2], subs: { [G2]: [sub(G2, "s2")] }, clusters: { s2: [mc("s2", "rg", "b")] } });
    const r = await setup({ a, b }).svc.refresh();
    expect(r.clusters.map((c) => c.name)).toEqual(["b"]);
    expect(r.accounts[0]).toMatchObject({ accountId: "a", tenants: [], state: "needs-sign-in" });
    expect(r.accounts[1].state).toBe("ok");
  });

  it("skips a subscription whose clusters fail with 403 and keeps its neighbour", async () => {
    const arm = fakeArm({
      tenants: [T1],
      subs: { [G1]: [sub(G1, "s1"), sub(G1, "s2")] },
      clusters: { s1: new ArmError("forbidden", 403), s2: [mc("s2", "rg", "b")] },
    });
    const r = await setup({ a: arm }).svc.refresh();
    expect(r.clusters.map((c) => c.name)).toEqual(["b"]);
    expect(r.accounts[0].tenants[0].state).toBe("ok");
    expect(r.accounts[0].tenants[0].error).toBe("Some subscriptions could not be listed");
  });

  it("gives clusters with the same name in different resource groups different keys", async () => {
    const arm = fakeArm({
      tenants: [T1],
      subs: { [G1]: [sub(G1, "s1")] },
      clusters: { s1: [mc("s1", "rg1", "prod"), mc("s1", "rg2", "prod")] },
    });
    const r = await setup({ a: arm }).svc.refresh();
    expect(r.clusters).toHaveLength(2);
    expect(new Set(r.clusters.map((c) => c.key)).size).toBe(2);
  });

  const one = (props: Record<string, unknown> = {}, cred: { user?: CredFn; admin?: CredFn } = {}) =>
    fakeArm({ tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "a", props)] } }, cred);

  it("lowercases a tenant ID that ARM sends in uppercase", async () => {
    const upper = G1.replace(/1/g, "A").toUpperCase();
    const arm = fakeArm({
      tenants: [{ tenantId: upper, displayName: "T" }],
      subs: { [upper.toLowerCase()]: [sub(upper.toLowerCase(), "s1")] },
      clusters: { s1: [mc("s1", "rg", "a")] },
    });
    const { svc } = setup({ a: arm });
    const r = await svc.refresh();
    expect(r.clusters.map((c) => c.tenantId)).toEqual([upper.toLowerCase()]);
    expect(r.accounts[0].tenants.map((t) => t.tenantId)).toEqual([upper.toLowerCase()]);
    expect(arm.listSubscriptions).toHaveBeenCalledWith(upper.toLowerCase());
  });

  it("fetches credentials once for a new cluster and not on a second refresh", async () => {
    const arm = one();
    const { svc, setInfo, info } = setup({ a: arm });
    await svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(1);
    // No server-fqdn for a public cluster: its default server is the public FQDN.
    expect(arm.listUserCredential).toHaveBeenCalledWith(G1, expect.any(String), false);
    expect(setInfo).toHaveBeenCalledTimes(1);
    expect(Object.values(info)[0].endpoints.public).toEqual({
      server: A_SERVER,
      certificateAuthorityData: "Q0E=",
    });
    await svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(1);
  });

  it("requests the private kind when the cluster only has a private fqdn", async () => {
    const arm = one(
      {
        fqdn: undefined,
        privateFQDN: "a.privatelink.io",
        apiServerAccessProfile: { enablePrivateCluster: true },
      },
      { user: async () => kubeconfig("https://a.privatelink.io:443") },
    );
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    // A private cluster's default server is the private FQDN.
    expect(arm.listUserCredential).toHaveBeenCalledWith(G1, expect.any(String), false);
    expect(Object.keys(Object.values(info)[0].endpoints)).toEqual(["private"]);
  });

  it("asks for the public FQDN of a private cluster that has one", async () => {
    const arm = one({ privateFQDN: "a.privatelink.io", apiServerAccessProfile: { enablePrivateCluster: true } });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledWith(G1, expect.any(String), true);
    expect(Object.keys(Object.values(info)[0].endpoints)).toEqual(["public"]);
  });

  it.each([
    ["another host", "https://evil.example.io:443"],
    ["http", "http://a.hcp.example.io:443"],
    ["a path", "https://a.hcp.example.io:443/x"],
  ])("stores a fixed error, not the endpoint, when the credential names %s", async (_name, server) => {
    const arm = one({}, { user: async () => kubeconfig(server) });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(Object.values(info)[0]).toEqual({
      endpoints: {},
      error: "Cluster credential names an unexpected server",
    });
  });

  it("falls back to admin credentials on 403 in admin mode and stores only the endpoint", async () => {
    const arm = one({ aadProfile: undefined }, { user: forbidden });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(arm.listAdminCredential).toHaveBeenCalledTimes(1);
    const stored = Object.values(info)[0];
    expect(stored).toEqual({ endpoints: { public: { server: A_SERVER, certificateAuthorityData: "Q0E=" } } });
    const text = JSON.stringify(stored);
    expect(text).not.toContain("SECRET-TOKEN");
    expect(text).not.toContain("clientKeyData");
    expect(text).not.toContain("token");
  });

  it("records which credential calls were denied, with their status, and logs it by cluster name", async () => {
    const arm = one({ aadProfile: undefined }, { user: forbidden, admin: forbidden });
    const { svc, info, log } = setup({ a: arm });
    await svc.refresh();
    const error =
      "no access to cluster config: listClusterUserCredential denied (403), listClusterAdminCredential denied (403)";
    expect(Object.values(info)[0]).toEqual({ endpoints: {}, error });
    expect(log).toHaveBeenCalledWith(`[AKS-CONNECTOR]: config of cluster a: ${error}`);
  });

  it("records a failed credential call as an error the next refresh retries, then stores the endpoint", async () => {
    const arm = one();
    arm.listUserCredential.mockRejectedValueOnce(
      new ArmError("ARM POST /subscriptions/s1/x/listClusterUserCredential failed: 400 BadRequest", 400),
    );
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(Object.values(info)[0]).toEqual({
      endpoints: {},
      error: "ARM POST /subscriptions/s1/x/listClusterUserCredential failed: 400 BadRequest",
      retry: true,
    });
    await svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(2);
    expect(Object.values(info)[0]).toEqual({
      endpoints: { public: { server: A_SERVER, certificateAuthorityData: "Q0E=" } },
    });
  });

  it("records a credential that cannot be read with a fixed message, never its content", async () => {
    const arm = one({}, { user: async () => b64("users: [{name: u, user: {token: SECRET-TOKEN}}]") });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(Object.values(info)[0]).toEqual({
      endpoints: {},
      error: "Cluster credential has no cluster server",
      retry: true,
    });
    expect(JSON.stringify(info)).not.toContain("SECRET-TOKEN");
  });

  it("caches no access for an entra cluster denied the user credential, without trying admin", async () => {
    const arm = one({}, { user: async () => Promise.reject(new ArmError("unauthorized", 401)) });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    expect(arm.listAdminCredential).not.toHaveBeenCalled();
    expect(Object.values(info)[0]).toEqual({
      endpoints: {},
      error: "no access to cluster config: listClusterUserCredential denied (401)",
    });
  });

  it("asks again on the next refresh for a cluster that was denied, so a role granted since is picked up", async () => {
    const arm = one({ aadProfile: undefined }, { user: forbidden, admin: forbidden });
    const { svc, info } = setup({ a: arm });
    await svc.refresh();
    arm.listAdminCredential.mockImplementation(async (_t: string, id: string) => kubeconfig(serverOf(id)));
    await svc.refresh();
    expect(arm.listAdminCredential).toHaveBeenCalledTimes(2);
    expect(Object.values(info)[0].endpoints.public?.server).toBe(A_SERVER);
  });

  it("does not ask again for a cluster whose config is stored", async () => {
    const arm = one();
    const { svc } = setup({ a: arm });
    await svc.refresh();
    await svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(1);
  });

  it("marks the tenant needs-sign-in when listing a subscription's clusters asks for it", async () => {
    const arm = fakeArm({
      tenants: [T1],
      subs: { [G1]: [sub(G1, "s1")] },
      clusters: { s1: new NeedsSignInError({ tenantId: G1 }) },
    });
    const r = await setup({ a: arm }).svc.refresh();
    expect(r.accounts[0].tenants[0]).toMatchObject({ tenantId: G1, state: "needs-sign-in" });
    expect(r.accounts[0].tenants[0].error).toBeUndefined();
  });

  it("finishes the refresh when storing one cluster's config throws", async () => {
    const arm = fakeArm(
      {
        tenants: [T1],
        subs: { [G1]: [sub(G1, "s1")] },
        clusters: { s1: [mc("s1", "rg", "a"), mc("s1", "rg", "b")] },
      },
      { user: forbidden },
    );
    const { svc, info, setInfo } = setup({ a: arm });
    setInfo.mockImplementationOnce(() => {
      throw new Error("store is read-only");
    });
    const r = await svc.refresh();
    expect(r.clusters.map((c) => c.name)).toEqual(["a", "b"]);
    // The failed store is recorded on its cluster, for the next refresh to retry, with a fixed message.
    expect(Object.values(info)).toHaveLength(2);
    expect(Object.values(info)).toEqual(
      expect.arrayContaining([
        { endpoints: {}, error: "Cluster configuration could not be fetched", retry: true },
        { endpoints: {}, error: "no access to cluster config: listClusterUserCredential denied (403)" },
      ]),
    );
  });

  it("drops clusters with a malformed resource ID and tenants with an unsafe ID", async () => {
    const bad = { ...mc("s1", "rg", "evil"), id: "@evil.example/subscriptions/s1/x" };
    const arm = fakeArm({
      tenants: [T1, { tenantId: "../t", displayName: "Bad" }],
      subs: { [G1]: [sub(G1, "s1")], "../t": [sub("../t", "s2")] },
      clusters: { s1: [mc("s1", "rg", "good"), bad], s2: [mc("s2", "rg", "other")] },
    });
    const { clusters } = await setup({ a: arm }).svc.refresh();
    expect(clusters.map((c) => c.name)).toEqual(["good"]);
    expect(arm.listUserCredential).toHaveBeenCalledTimes(1);
  });

  it("still fetches credentials when the stored concurrency is not a number", async () => {
    const arm = fakeArm({ tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: [mc("s1", "rg", "a")] } });
    await setup({ a: arm }, { concurrency: Number.NaN }).svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(1);
  });

  it("never runs more than `concurrency` credential calls at once", async () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    let active = 0;
    let peak = 0;
    const arm = fakeArm(
      { tenants: [T1], subs: { [G1]: [sub(G1, "s1")] }, clusters: { s1: names.map((n) => mc("s1", "rg", n)) } },
      {
        user: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return kubeconfig(A_SERVER);
        },
      },
    );
    await setup({ a: arm }, { concurrency: 2 }).svc.refresh();
    expect(arm.listUserCredential).toHaveBeenCalledTimes(7);
    expect(peak).toBe(2);
  });

  it("lists tenants and subscriptions in parallel, never more than `concurrency` listings at once", async () => {
    let active = 0;
    let peak = 0;
    const slow = async <T>(value: T): Promise<T> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return value;
    };
    const subsOf = (t: string): ArmSubscription[] => ["1", "2", "3"].map((n) => sub(t, `${t.slice(0, 1)}-s${n}`));
    const arm = fakeArm({ tenants: [T1, T2] });
    arm.listSubscriptions.mockImplementation((t: string) => slow(subsOf(t)));
    arm.listManagedClusters.mockImplementation((_t: string, s: string) => slow([mc(s, "rg", `c-${s}`)]));
    const r = await setup({ a: arm }, { concurrency: 3 }).svc.refresh();
    expect(r.clusters).toHaveLength(6);
    expect(peak).toBe(3);
  });

  it("keeps the listing order of tenants, clusters and gaps when later listings answer first", async () => {
    const delays: Record<string, number> = { [G1]: 20, [G2]: 1, s1: 15, s2: 1 };
    const wait = (key: string) => new Promise((r) => setTimeout(r, delays[key] ?? 0));
    const arm = fakeArm({ tenants: [T1, T2] });
    arm.listSubscriptions.mockImplementation(async (t: string) => {
      await wait(t);
      return t === G1 ? [sub(G1, "s1"), sub(G1, "s2")] : [sub(G2, "s3"), sub(G2, "s4")];
    });
    arm.listManagedClusters.mockImplementation(async (_t: string, s: string) => {
      await wait(s);
      if (s === "s2" || s === "s4") throw new ArmError("busy", 503);
      return [mc(s, "rg", `c-${s}`)];
    });
    const r = await setup({ a: arm }, { concurrency: 8 }).svc.refresh();
    expect(r.accounts[0].tenants.map((t) => t.tenantId)).toEqual([G1, G2]);
    expect(r.clusters.map((c) => c.name)).toEqual(["c-s1", "c-s3"]);
    expect(r.incomplete).toEqual([
      { accountId: "a", tenantId: G1, subscriptionId: "s2" },
      { accountId: "a", tenantId: G2, subscriptionId: "s4" },
    ]);
  });

  it("refreshClusterConfig fails on a 500, a network error or a sign-in request; refresh() records it for retry", async () => {
    const failures = [
      new ArmError("ARM POST x failed: 500", 500),
      new ArmError("ARM POST x failed: network error", 0),
      new NeedsSignInError({ accountId: "a", tenantId: G1 }),
    ];
    for (const failure of failures) {
      const arm = one({}, { user: async () => Promise.reject(failure) });
      const { svc, setInfo } = setup({ a: arm });
      const { clusters } = await svc.refresh();
      expect(setInfo).toHaveBeenCalledTimes(1);
      expect(setInfo.mock.calls[0][1]).toEqual({ endpoints: {}, error: failure.message, retry: true });
      await expect(svc.refreshClusterConfig(clusters[0])).rejects.toBe(failure);
      expect(setInfo).toHaveBeenCalledTimes(1);
    }
  });

  it("refreshClusterConfig fails when the admin fallback fails for a reason other than access", async () => {
    const failure = new ArmError("ARM POST x failed: 503", 503);
    const arm = one({ aadProfile: undefined }, { user: forbidden, admin: async () => Promise.reject(failure) });
    const { svc } = setup({ a: arm });
    const { clusters } = await svc.refresh();
    await expect(svc.refreshClusterConfig(clusters[0])).rejects.toBe(failure);
  });

  it("refreshClusterConfig calls the credential API even when the cache holds an error", async () => {
    const arm = one();
    const { svc, info } = setup({ a: arm });
    const r = await svc.refresh();
    const key = r.clusters[0].key;
    info[key] = { endpoints: {}, error: "no access to cluster config" };
    await svc.refreshClusterConfig(r.clusters[0]);
    expect(arm.listUserCredential).toHaveBeenCalledTimes(2);
    expect(info[key].error).toBeUndefined();
    expect(info[key].endpoints.public?.server).toBe(A_SERVER);
  });
});
