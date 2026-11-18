import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useId } from "react";
import { buildCatalogTree, type CatalogView, type TreeCluster } from "../common/catalog-tree";
import { authLabel, type ClusterOverrides } from "../common/model";
import { mutedStyle, panelStyle, rowStyle, successStyle, treeListStyle, warningStyle } from "./ui";

import type { CSSProperties } from "react";

import type { AksStore } from "../common/store";

const { Button } = Renderer.Component;

/**
 * The part of `AksStore` the block reads; mobx tracks the reads, so the block follows refreshes. It never writes the
 * store: the host syncs the whole model, so a renderer write could roll back newer data in main.
 */
type CatalogViewStore = Pick<AksStore, "clusters" | "clusterInfo" | "overrides" | "accountOrder" | "catalogView">;

/** The host's catalog entities, by ID; an entity of a stored cluster may not exist yet, or any more. */
interface CatalogEntities {
  getById(id: string): { status: { phase: string } } | undefined;
}

/** The entity's phase; `unknown` for a missing entity or a phase the host may add later. */
type Status = "connected" | "connecting" | "disconnected" | "deleting" | "unknown";
const KNOWN_PHASES: readonly string[] = ["connected", "connecting", "disconnected", "deleting"];

const STATUS_STYLE: Record<Status, CSSProperties> = {
  connected: successStyle,
  connecting: warningStyle,
  disconnected: mutedStyle,
  deleting: mutedStyle,
  unknown: mutedStyle,
};

function statusOf(entities: CatalogEntities, key: string): Status {
  const phase = entities.getById(key)?.status.phase;
  return phase !== undefined && KNOWN_PHASES.includes(phase) ? (phase as Status) : "unknown";
}

function Fact({ name, value }: { name: string; value: string }) {
  return (
    <span>
      <span style={mutedStyle}>{name}</span> <span>{value}</span>
    </span>
  );
}

/** An observer of its own: it reads the entity's phase, which the parent's render does not track. */
const ClusterRow = observer(function ClusterRow({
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
  const notRunning = cluster.powerState !== "Running";
  return (
    <li>
      <div style={rowStyle}>
        <span>{name}</span>
        <span style={STATUS_STYLE[status]}>{status}</span>
        {notRunning && <span style={warningStyle}>{cluster.powerState}</span>}
        {/* Without an entity (or with a phase this code does not know) the host may have no cluster to open; a deleting
            one is going away. */}
        <Button
          label="Connect"
          aria-label={`Connect ${name}`}
          disabled={status === "unknown" || status === "deleting"}
          // The power state is a snapshot from the last refresh, so it only explains, never blocks.
          title={notRunning ? `The cluster is ${cluster.powerState} in Azure` : undefined}
          onClick={() => navigate(`/cluster/${key}`)}
        />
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
});

/**
 * The Azure block above Catalog → Clusters: tenant → subscription → cluster, compact or detailed, collapsible. The view
 * is kept in the store, so it survives a restart: `setView` asks main to save it, and the block follows the store once
 * main's model arrives. Dependencies come in as props, so tests need no host.
 */
export const AzureCatalogView = observer(function AzureCatalogView({
  store,
  entities,
  navigate,
  setView,
}: {
  store: CatalogViewStore;
  entities: CatalogEntities;
  navigate: (path: string) => void;
  setView: (next: CatalogView) => void;
}) {
  const listId = useId();
  const tree = buildCatalogTree(store.clusters, store.clusterInfo);
  const view = store.catalogView;
  const change = (patch: Partial<CatalogView>) => setView({ ...view, ...patch });

  if (tree.length === 0) {
    // Signed in without clusters (yet): the table and Preferences say enough.
    if (store.accountOrder.length > 0) return null;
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
          onClick={() => change({ mode: detailed ? "compact" : "detailed" })}
        />
        <Button
          label={view.collapsed ? "Expand" : "Collapse"}
          aria-expanded={!view.collapsed}
          aria-controls={view.collapsed ? undefined : listId}
          onClick={() => change({ collapsed: !view.collapsed })}
        />
      </div>
      {!view.collapsed && (
        <ul id={listId} style={treeListStyle}>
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
