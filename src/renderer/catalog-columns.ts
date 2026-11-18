import type { Renderer } from "@freelensapp/extensions";

import type { AksCluster } from "../common/model";
import type { AksStore } from "../common/store";

type ColumnRegistration = Renderer.Component.AdditionalCategoryColumnRegistration;
type Entity = Parameters<ColumnRegistration["renderCell"]>[0];
type ClusterSource = Pick<AksStore, "clusters">;

/** The catalog category of clusters, which both the columns and the Azure block extend. */
export const CLUSTER_CATEGORY = { kind: "KubernetesCluster", group: "entity.k8slens.dev" } as const;

/**
 * The stored cluster behind an entity of this extension. Other entities, and one whose key the store does not have
 * (yet, or any more), get none: their cells, sort keys and search text are an empty string, so sorting stays stable.
 */
function clusterOf(store: ClusterSource, entity: Entity): AksCluster | undefined {
  if (entity.metadata.source !== "azure-aks") return undefined;
  const key = entity.getId();
  return Object.hasOwn(store.clusters, key) ? store.clusters[key] : undefined;
}

function column(
  store: ClusterSource,
  id: string,
  title: string,
  value: (cluster: AksCluster) => string,
): ColumnRegistration {
  const text = (entity: Entity): string => {
    const cluster = clusterOf(store, entity);
    return cluster === undefined ? "" : value(cluster);
  };
  return {
    ...CLUSTER_CATEGORY,
    id,
    titleProps: { title },
    renderCell: text,
    sortCallback: text,
    searchFilter: text,
  };
}

/** Tenant, subscription and resource group columns in Catalog → Clusters, read from the renderer's store. */
export function catalogColumns(store: ClusterSource): ColumnRegistration[] {
  return [
    column(store, "aks-tenant", "Tenant", (c) => c.tenantName || c.tenantId),
    column(store, "aks-subscription", "Subscription", (c) => c.subscriptionName || c.subscriptionId),
    column(store, "aks-resource-group", "Resource group", (c) => c.resourceGroup),
  ];
}
