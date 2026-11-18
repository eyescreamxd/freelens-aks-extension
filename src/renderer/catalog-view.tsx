import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { buildCatalogTree, type CatalogView, type TreeCluster } from "../common/catalog-tree";
import { authLabel, type ClusterOverrides } from "../common/model";
import { mutedStyle, panelStyle, rowStyle, successStyle, treeListStyle, warningStyle } from "./ui";

import type { CSSProperties } from "react";

import type { AksStore } from "../common/store";

const { Button } = Renderer.Component;

/** The part of `AksStore` the block reads and writes; mobx tracks the reads, so the block follows refreshes. */
type CatalogViewStore = Pick<AksStore, "clusters" | "clusterInfo" | "overrides" | "catalogView" | "setCatalogView">;

/** The host's catalog entities, by ID; an entity of a stored cluster may not exist yet, or any more. */
interface CatalogEntities {
  getById(id: string): { status: { phase: string } } | undefined;
}

type Status = "connected" | "connecting" | "disconnected" | "unknown";

const STATUS_STYLE: Record<Status, CSSProperties> = {
  connected: successStyle,
  connecting: warningStyle,
  disconnected: mutedStyle,
  unknown: mutedStyle,
};

function statusOf(entities: CatalogEntities, key: string): Status {
  const phase = entities.getById(key)?.status.phase;
  return phase === "connected" || phase === "connecting" || phase === "disconnected" ? phase : "unknown";
}

function Fact({ name, value }: { name: string; value: string }) {
  return (
    <span>
      <span style={mutedStyle}>{name}</span> <span>{value}</span>
    </span>
  );
}

function ClusterRow({
  item,
  overrides,
  detailed,
  entities,
  navigate,
}: {
  item: TreeCluster;
  overrides: ClusterOverrides | undefined;
  detailed: boolean;
  entities: CatalogEntities;
  navigate: (path: string) => void;
}) {
  const { key, cluster, info } = item;
  const name = cluster.name || key;
  const status = statusOf(entities, key);
  return (
    <li aria-label={name}>
      <div style={rowStyle}>
        <span>{name}</span>
        <span style={STATUS_STYLE[status]}>{status}</span>
        {/* Without an entity the host has no cluster to open. */}
        <Button label="Connect" disabled={status === "unknown"} onClick={() => navigate(`/cluster/${key}`)} />
      </div>
      {detailed && (
        <div style={rowStyle}>
          <Fact name="Kubernetes" value={cluster.kubernetesVersion} />
          <Fact name="Region" value={cluster.location} />
          <Fact name="Power state" value={cluster.powerState} />
          <Fact name="Sign-in" value={authLabel(cluster, overrides)} />
          <Fact name="Resource group" value={cluster.resourceGroup} />
        </div>
      )}
      {info?.error !== undefined && <div style={warningStyle}>Cluster config: {info.error}</div>}
    </li>
  );
}

/**
 * The Azure block above Catalog → Clusters: tenant → subscription → cluster, compact or detailed, collapsible. The view
 * is kept in the store, so it survives a restart. Dependencies come in as props, so tests need no host.
 */
export const AzureCatalogView = observer(function AzureCatalogView({
  store,
  entities,
  navigate,
}: {
  store: CatalogViewStore;
  entities: CatalogEntities;
  navigate: (path: string) => void;
}) {
  const tree = buildCatalogTree(store.clusters, store.clusterInfo);
  const view = store.catalogView;
  const setView = (patch: Partial<CatalogView>) => store.setCatalogView({ ...view, ...patch });

  if (tree.length === 0) {
    return (
      <div style={panelStyle}>
        <strong>Azure</strong> <span style={mutedStyle}>No AKS clusters yet. Sign in in Preferences → Azure AKS.</span>
      </div>
    );
  }

  const detailed = view.mode === "detailed";
  return (
    <div style={panelStyle}>
      <div style={rowStyle}>
        <strong>Azure</strong>
        <Button
          label={detailed ? "Compact" : "Detailed"}
          onClick={() => setView({ mode: detailed ? "compact" : "detailed" })}
        />
        <Button
          label={view.collapsed ? "Expand" : "Collapse"}
          onClick={() => setView({ collapsed: !view.collapsed })}
        />
      </div>
      {!view.collapsed && (
        <ul style={treeListStyle}>
          {tree.map((tenant) => (
            <li key={tenant.tenantId}>
              <strong title={tenant.tenantId}>{tenant.label}</strong>
              <ul style={treeListStyle}>
                {tenant.subscriptions.map((sub) => (
                  <li key={sub.subscriptionId}>
                    <span title={sub.subscriptionId}>{sub.label}</span>
                    <ul style={treeListStyle}>
                      {sub.clusters.map((item) => (
                        <ClusterRow
                          key={item.key}
                          item={item}
                          overrides={Object.hasOwn(store.overrides, item.key) ? store.overrides[item.key] : undefined}
                          detailed={detailed}
                          entities={entities}
                          navigate={navigate}
                        />
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
