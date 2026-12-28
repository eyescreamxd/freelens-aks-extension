import { Common } from "@freelensapp/extensions";
import { type IObservableArray, observable } from "mobx";
import {
  type AksCluster,
  authLabel,
  type ClusterInfo,
  type ClusterOverrides,
  isDnsHostname,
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

/**
 * The server of a cluster without a stored CA (no access to its configuration, or an fqdn that is not a host name).
 * `.invalid` never resolves, so kubectl runs the helper, which says why, and connects nowhere: with no CA the
 * system roots would accept any public host that the server named.
 */
const UNAVAILABLE_SERVER = "https://cluster-unavailable.invalid:443";

export class AksCatalog {
  readonly entities: IObservableArray<Common.Catalog.KubernetesCluster> = observable.array([], { deep: false });
  private known = new Map<string, AksCluster>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CatalogDeps) {}

  /** Resolves once every apply and clear queued so far has settled; used on deactivation. */
  drain(): Promise<void> {
    return this.queue;
  }

  /** Serialized with clear(): overlapping calls run one after another, a rejection does not block the next. */
  apply(clusters: AksCluster[]): Promise<void> {
    return this.enqueue(() => this.applyNow(clusters));
  }

  /** Removal only: never calls exec(), so sign-out clears the catalog even when no nonce or endpoint exists. */
  clear(): Promise<void> {
    return this.enqueue(() => this.removeAllBut(new Set()));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Removes first, so a cluster that vanished goes even when the endpoint (exec) is unavailable for the writes. */
  private async applyNow(clusters: AksCluster[]): Promise<void> {
    await this.removeAllBut(new Set(clusters.map((c) => c.key)));
    if (clusters.length === 0) return;
    const exec = await this.deps.exec();
    for (const c of clusters) {
      await this.deps.writer.write(c.tenantId, c.key, buildExecKubeconfig(c.key, this.endpointFor(c), exec));
      this.upsertEntity(c);
      this.known.set(c.key, c);
    }
  }

  /**
   * Removals come from the live entities as well as `known`, so a failed earlier apply cannot leak them. Then the
   * tenant folders left empty go too: in the queue, no write of this catalog runs between their check and removal.
   */
  private async removeAllBut(wanted: Set<string>): Promise<void> {
    const stale = new Set([...this.known.keys(), ...this.entities.map((e) => e.getId())]);
    for (const key of stale) {
      if (!wanted.has(key)) await this.remove(key);
    }
    await this.deps.writer.pruneEmptyDirs().catch(() => undefined);
  }

  /**
   * Server for the selected kind: the cached endpoint, else derived from the ARM fqdn with the stored CA. Never a
   * server without a CA: one with none goes to UNAVAILABLE_SERVER, as does a cluster with no server at all, which
   * stays in the catalog so the user sees it and its connect says why.
   */
  private endpointFor(c: AksCluster): ClusterEndpoint {
    const info = this.deps.getInfo(c.key);
    const kind = selectServerKind(c, this.deps.getOverrides(c.key));
    const stored = info ? Object.values(info.endpoints) : [];
    const withCa = (ep: ClusterEndpoint): ClusterEndpoint =>
      ep.certificateAuthorityData === "" ? { server: UNAVAILABLE_SERVER, certificateAuthorityData: "" } : ep;
    if (kind === undefined) return withCa(stored[0] ?? { server: UNAVAILABLE_SERVER, certificateAuthorityData: "" });
    const own = info?.endpoints[kind];
    if (own) return withCa(own);
    const host = kind === "public" ? c.fqdn : c.privateFqdn;
    const ca = stored.find((ep) => ep.certificateAuthorityData !== "")?.certificateAuthorityData ?? "";
    if (!isDnsHostname(host)) return { server: UNAVAILABLE_SERVER, certificateAuthorityData: "" };
    return withCa({ server: `https://${host}:443`, certificateAuthorityData: ca });
  }

  private labelsFor(c: AksCluster): Record<string, string> {
    const o = this.deps.getOverrides(c.key);
    const accountId = selectAccount(c, o);
    const info = this.deps.getInfo(c.key);
    const unavailable = info === undefined || info.error !== undefined || Object.keys(info.endpoints).length === 0;
    return {
      "azure-account": accountId === undefined ? "" : this.deps.usernameOf(accountId),
      "azure-tenant": c.tenantName,
      "azure-subscription": c.subscriptionName,
      "azure-resource-group": c.resourceGroup,
      "azure-region": c.location,
      "aks-auth": unavailable ? "unavailable" : authLabel(c, o),
      "aks-private": String(c.privateCluster),
      "aks-ip-restricted": String(c.ipRestricted === true),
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

  private async remove(key: string): Promise<void> {
    const entity = this.entities.find((e) => e.getId() === key);
    if (entity) {
      try {
        if (this.deps.isConnected(key)) await entity.disconnect();
      } catch {
        // A failed disconnect must not keep the entity: its account may be signed out already.
      }
      this.entities.remove(entity);
    }
    const c = this.known.get(key);
    if (c) await this.deps.writer.remove(c.tenantId, key);
    this.known.delete(key);
  }
}
