import type { AksCluster, ClusterInfo } from "./model";

/** How the Azure block above the catalog's cluster table is shown; kept in the store. */
export type CatalogView = { mode: "compact" | "detailed"; collapsed: boolean };

export const DEFAULT_CATALOG_VIEW: CatalogView = { mode: "compact", collapsed: false };

export interface TreeCluster {
  key: string;
  cluster: AksCluster;
  info?: ClusterInfo;
}

export interface TreeSubscription {
  subscriptionId: string;
  label: string;
  clusters: TreeCluster[];
}

export interface TreeTenant {
  tenantId: string;
  label: string;
  subscriptions: TreeSubscription[];
}

const compareLabels = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: "base" });

/** By label, then by ID, so two groups with the same name keep one order. */
const byLabel = <T extends { label: string; id: string }>(a: T, b: T): number =>
  compareLabels(a.label, b.label) || compareLabels(a.id, b.id);

/**
 * Tenant → subscription → cluster. Groups are keyed by ID, so two tenants with the same name stay apart, and labelled
 * by name, or by ID when the name is empty.
 */
export function buildCatalogTree(
  clusters: Record<string, AksCluster>,
  info: Record<string, ClusterInfo>,
): TreeTenant[] {
  const tenants = new Map<string, TreeTenant>();
  // Subscription IDs are unique in Azure, but a hand-edited store may repeat one under two tenants.
  const subscriptions = new Map<string, TreeSubscription>();

  for (const [key, cluster] of Object.entries(clusters)) {
    let tenant = tenants.get(cluster.tenantId);
    if (tenant === undefined) {
      tenant = { tenantId: cluster.tenantId, label: cluster.tenantName || cluster.tenantId, subscriptions: [] };
      tenants.set(cluster.tenantId, tenant);
    }
    const subKey = `${cluster.tenantId}/${cluster.subscriptionId}`;
    let sub = subscriptions.get(subKey);
    if (sub === undefined) {
      sub = {
        subscriptionId: cluster.subscriptionId,
        label: cluster.subscriptionName || cluster.subscriptionId,
        clusters: [],
      };
      subscriptions.set(subKey, sub);
      tenant.subscriptions.push(sub);
    }
    sub.clusters.push(Object.hasOwn(info, key) ? { key, cluster, info: info[key] } : { key, cluster });
  }

  const result = [...tenants.values()];
  result.sort((a, b) => byLabel({ label: a.label, id: a.tenantId }, { label: b.label, id: b.tenantId }));
  for (const tenant of result) {
    tenant.subscriptions.sort((a, b) =>
      byLabel({ label: a.label, id: a.subscriptionId }, { label: b.label, id: b.subscriptionId }),
    );
    for (const sub of tenant.subscriptions) {
      sub.clusters.sort((a, b) => byLabel({ label: a.cluster.name, id: a.key }, { label: b.cluster.name, id: b.key }));
    }
  }
  return result;
}
