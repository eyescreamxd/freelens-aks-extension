import { Common } from "@freelensapp/extensions";
import { action, observable, toJS } from "mobx";
import { type CatalogView, DEFAULT_CATALOG_VIEW } from "./catalog-tree";
import {
  type AksCluster,
  AZURE_CLI_CLIENT_ID,
  type ClusterInfo,
  type ClusterOverrides,
  clampConcurrency,
  DEFAULT_CONCURRENCY,
} from "./model";
import { toCatalogView, toClusterInfo, toClusters, toEndpointId, toStringList } from "./store-shape";

export interface AksStoreModel {
  clientId: string;
  concurrency: number;
  /** homeAccountId in sign-in order (not a secret). */
  accountOrder: string[];
  /** 16 hex chars, shared by win32 and POSIX endpoints. */
  endpointId?: string;
  /** Last discovered list, written after every refresh. */
  clusters: Record<string, AksCluster>;
  overrides: Record<string, ClusterOverrides>;
  clusterInfo: Record<string, ClusterInfo>;
  lastRefresh?: string;
  /** View of the Azure block in the catalog; a file without it, or with an invalid one, gets the default. */
  catalogView: CatalogView;
}

const countOf = (value: unknown): number =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value).length : 0;

/** One warning for every kind of entry a load dropped, with counts only: the entries are the user's data. */
function warnDropped(counts: Array<[what: string, stored: number, kept: number]>): void {
  const dropped = counts.filter(([, stored, kept]) => kept < stored);
  if (dropped.length === 0) return;
  const parts = dropped.map(([what, stored, kept]) => `${stored - kept} of ${stored} ${what}`).join(", ");
  Common.logger.warn(`[AKS-CONNECTOR]: the store file had entries that failed its checks and were dropped: ${parts}`);
}

export class AksStore extends Common.Store.ExtensionStore<AksStoreModel> {
  @observable accessor clientId: string = AZURE_CLI_CLIENT_ID;
  @observable accessor concurrency = DEFAULT_CONCURRENCY;
  @observable accessor accountOrder: string[] = [];
  @observable accessor endpointId: string | undefined = undefined;
  @observable accessor clusters: Record<string, AksCluster> = {};
  @observable accessor overrides: Record<string, ClusterOverrides> = {};
  @observable accessor clusterInfo: Record<string, ClusterInfo> = {};
  @observable accessor lastRefresh: string | undefined = undefined;
  @observable accessor catalogView: CatalogView = { ...DEFAULT_CATALOG_VIEW };

  constructor() {
    super({
      configName: "aks-connector-store",
      defaults: {
        clientId: AZURE_CLI_CLIENT_ID,
        concurrency: DEFAULT_CONCURRENCY,
        accountOrder: [],
        clusters: {},
        overrides: {},
        clusterInfo: {},
        catalogView: { ...DEFAULT_CATALOG_VIEW },
      },
    });
  }

  /** The store file is user-writable: every value is checked on load, and an invalid entry is dropped. */
  fromStore(data: Partial<AksStoreModel>): void {
    this.clientId = typeof data.clientId === "string" ? data.clientId : AZURE_CLI_CLIENT_ID;
    this.concurrency = clampConcurrency(data.concurrency);
    this.accountOrder = toStringList(data.accountOrder);
    this.endpointId = toEndpointId(data.endpointId);
    this.clusters = toClusters(data.clusters);
    this.overrides = typeof data.overrides === "object" && data.overrides !== null ? data.overrides : {};
    this.clusterInfo = toClusterInfo(data.clusterInfo, this.clusters);
    warnDropped([
      ["clusters", countOf(data.clusters), Object.keys(this.clusters).length],
      ["cluster infos", countOf(data.clusterInfo), Object.keys(this.clusterInfo).length],
    ]);
    this.lastRefresh = typeof data.lastRefresh === "string" ? data.lastRefresh : undefined;
    this.catalogView = toCatalogView(data.catalogView);
  }

  /**
   * Plain data, not mobx proxies: the host sends the model to the other process over Electron IPC, whose structured
   * clone refuses a proxy, so a proxied model never reaches the renderer and its store keeps what it loaded at start.
   * An unset optional field is left out: the host writes each key with conf, which throws on `undefined`, and a throw
   * there skips the remaining keys and the message to the other process.
   */
  toJSON(): AksStoreModel {
    // toJS returns a plain (non-observable) root as it is, so each observable field is converted on its own.
    return {
      clientId: this.clientId,
      concurrency: this.concurrency,
      accountOrder: toJS(this.accountOrder),
      ...(this.endpointId === undefined ? {} : { endpointId: this.endpointId }),
      clusters: toJS(this.clusters),
      overrides: toJS(this.overrides),
      clusterInfo: toJS(this.clusterInfo),
      ...(this.lastRefresh === undefined ? {} : { lastRefresh: this.lastRefresh }),
      catalogView: toJS(this.catalogView),
    };
  }

  @action setClientId(clientId: string): void {
    this.clientId = clientId;
  }

  /** Also drops the cached info of clusters no longer listed, which a later listing fetches again. */
  @action setClusters(clusters: Record<string, AksCluster>): void {
    this.clusters = clusters;
    const kept = Object.entries(this.clusterInfo).filter(([key]) => Object.hasOwn(clusters, key));
    if (kept.length !== Object.keys(this.clusterInfo).length) this.clusterInfo = Object.fromEntries(kept);
  }

  @action setInfo(key: string, info: ClusterInfo): void {
    this.clusterInfo = { ...this.clusterInfo, [key]: info };
  }

  @action setOverrides(key: string, overrides: ClusterOverrides | undefined): void {
    const next = { ...this.overrides };
    if (overrides === undefined) delete next[key];
    else next[key] = overrides;
    this.overrides = next;
  }

  @action setAccountOrder(order: string[]): void {
    this.accountOrder = order;
  }

  @action setEndpointId(id: string | undefined): void {
    this.endpointId = id;
  }

  /** Main only, on the renderer's request: a renderer write would sync its whole, possibly stale, model back to main. */
  @action setCatalogView(next: CatalogView): void {
    this.catalogView = next;
  }

  @action setLastRefresh(iso: string | undefined): void {
    this.lastRefresh = iso;
  }
}
