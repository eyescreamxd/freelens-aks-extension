import { describe, expect, it } from "vitest";
import { buildCatalogTree } from "./catalog-tree";

import type { AksCluster, ClusterInfo } from "./model";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";

function cluster(key: string, extra: Partial<AksCluster> = {}): AksCluster {
  return {
    key,
    resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/${key}`,
    name: key,
    tenantId: T1,
    tenantName: "Contoso",
    subscriptionId: "sub-1",
    subscriptionName: "Prod",
    resourceGroup: "rg",
    location: "westeurope",
    kubernetesVersion: "1.30.0",
    powerState: "Running",
    aadManaged: true,
    aadLegacy: false,
    azureRbac: false,
    localAccountsDisabled: false,
    privateCluster: false,
    accountIds: ["a"],
    ...extra,
  };
}

const byKey = (...clusters: AksCluster[]): Record<string, AksCluster> =>
  Object.fromEntries(clusters.map((c) => [c.key, c]));

describe("buildCatalogTree", () => {
  it("groups by tenant id then subscription id, labels by name", () => {
    const tree = buildCatalogTree(
      byKey(
        cluster("a", { tenantId: T1, tenantName: "Same" }),
        cluster("b", { tenantId: T2, tenantName: "Same" }),
        cluster("c", { tenantId: T1, tenantName: "Same", subscriptionId: "sub-2", subscriptionName: "Prod" }),
      ),
      {},
    );
    expect(tree.map((t) => [t.tenantId, t.label])).toEqual(
      expect.arrayContaining([
        [T1, "Same"],
        [T2, "Same"],
      ]),
    );
    expect(tree).toHaveLength(2);
    const t1 = tree.find((t) => t.tenantId === T1);
    expect(t1?.subscriptions.map((s) => [s.subscriptionId, s.label])).toEqual([
      ["sub-1", "Prod"],
      ["sub-2", "Prod"],
    ]);
    expect(t1?.subscriptions[0].clusters.map((c) => c.key)).toEqual(["a"]);
  });

  it("falls back to the id when a name is empty", () => {
    const [tenant] = buildCatalogTree(byKey(cluster("a", { tenantName: "", subscriptionName: "" })), {});
    expect(tenant.label).toBe(T1);
    expect(tenant.subscriptions[0].label).toBe("sub-1");
  });

  it("sorts tenants, subscriptions and clusters by label case-insensitively", () => {
    const tree = buildCatalogTree(
      byKey(
        cluster("k1", { name: "beta", tenantId: T1, tenantName: "zeta", subscriptionId: "s1", subscriptionName: "b" }),
        cluster("k2", { name: "Alpha", tenantId: T1, tenantName: "zeta", subscriptionId: "s1", subscriptionName: "b" }),
        cluster("k3", { name: "x", tenantId: T1, tenantName: "zeta", subscriptionId: "s2", subscriptionName: "A" }),
        cluster("k4", { name: "y", tenantId: T2, tenantName: "Eta" }),
      ),
      {},
    );
    expect(tree.map((t) => t.label)).toEqual(["Eta", "zeta"]);
    expect(tree[1].subscriptions.map((s) => s.label)).toEqual(["A", "b"]);
    expect(tree[1].subscriptions[1].clusters.map((c) => c.cluster.name)).toEqual(["Alpha", "beta"]);
  });

  it("attaches clusterInfo by key", () => {
    const info: ClusterInfo = { endpoints: {}, error: "no access" };
    const [tenant] = buildCatalogTree(byKey(cluster("a"), cluster("b")), { a: info });
    const [a, b] = tenant.subscriptions[0].clusters;
    expect(a.info).toBe(info);
    expect(b.info).toBeUndefined();
  });

  it("returns [] for no clusters", () => {
    expect(buildCatalogTree({}, {})).toEqual([]);
  });
});
