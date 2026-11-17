import { Common } from "@freelensapp/extensions";
import { type IObservableArray, observable } from "mobx";
import {
  type AksCluster,
  authLabel,
  type ClusterInfo,
  type ClusterOverrides,
  selectAccount,
  selectServerKind,
} from "../common/model";
import { buildExecKubeconfig, type ClusterEndpoint, type ExecTarget, type KubeconfigWriter } from "./kubeconfig";

export interface CatalogDeps {
  writer: KubeconfigWriter;
  exec: () => Promise<ExecTarget>;
  usernameOf: (accountId: string) => string;
  getInfo: (key: string) => ClusterInfo | undefined;
  getOverrides: (key: string) => ClusterOverrides | undefined;
  isConnected: (key: string) => boolean;
}

const SOURCE = "azure-aks";

export class AksCatalog {
  readonly entities: IObservableArray<Common.Catalog.KubernetesCluster> = observable.array([], { deep: false });
  private known = new Map<string, AksCluster>();

  constructor(private readonly deps: CatalogDeps) {}

  find(key: string): AksCluster | undefined {
    return this.known.get(key);
  }

  async apply(clusters: AksCluster[]): Promise<void> {
    const exec = await this.deps.exec();
    const next = new Map<string, AksCluster>();
    for (const c of clusters) {
      const ep = this.endpointFor(c);
      if (ep === undefined) continue; // nothing to connect to
      next.set(c.key, c);
      await this.deps.writer.write(c.tenantId, c.key, buildExecKubeconfig(c.key, ep, exec));
      this.upsertEntity(c);
    }
    for (const [key, old] of this.known) {
      if (!next.has(key)) await this.remove(key, old);
    }
    this.known = next;
  }

  async clear(): Promise<void> {
    for (const [key, c] of this.known) await this.remove(key, c);
    this.known = new Map();
  }

  /** Server for the selected kind: cached endpoint, else derived from the ARM fqdn with the stored CA. */
  private endpointFor(c: AksCluster): ClusterEndpoint | undefined {
    const info = this.deps.getInfo(c.key);
    const kind = selectServerKind(c, this.deps.getOverrides(c.key));
    const stored = info ? Object.values(info.endpoints) : [];
    if (kind === undefined) return stored[0];
    const own = info?.endpoints[kind];
    if (own) return own;
    const host = kind === "public" ? c.fqdn : c.privateFqdn;
    return { server: `https://${host}:443`, certificateAuthorityData: stored[0]?.certificateAuthorityData ?? "" };
  }

  private labelsFor(c: AksCluster): Record<string, string> {
    const o = this.deps.getOverrides(c.key);
    const accountId = selectAccount(c, o);
    return {
      "azure-account": accountId === undefined ? "" : this.deps.usernameOf(accountId),
      "azure-tenant": c.tenantName,
      "azure-subscription": c.subscriptionName,
      "azure-resource-group": c.resourceGroup,
      "azure-region": c.location,
      "aks-auth": authLabel(c, o),
      "aks-private": String(c.privateCluster),
      "aks-power-state": c.powerState,
    };
  }

  private upsertEntity(c: AksCluster): void {
    const path = this.deps.writer.pathFor(c.tenantId, c.key);
    const labels = this.labelsFor(c);
    const existing = this.entities.find((e) => e.getId() === c.key);
    if (existing) {
      existing.metadata.name = c.name;
      existing.metadata.labels = labels;
      existing.spec.kubeconfigPath = path;
      return;
    }
    this.entities.push(
      new Common.Catalog.KubernetesCluster({
        metadata: { uid: c.key, name: c.name, source: SOURCE, labels },
        spec: { kubeconfigPath: path, kubeconfigContext: c.key },
        status: { phase: "disconnected" },
      }),
    );
  }

  private async remove(key: string, c: AksCluster): Promise<void> {
    const entity = this.entities.find((e) => e.getId() === key);
    if (entity) {
      if (this.deps.isConnected(key)) await entity.disconnect();
      this.entities.remove(entity);
    }
    await this.deps.writer.remove(c.tenantId, key);
  }
}
