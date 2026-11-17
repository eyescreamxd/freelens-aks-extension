import { Common } from "@freelensapp/extensions";
import { action, observable } from "mobx";
import {
  type AksCluster,
  AZURE_CLI_CLIENT_ID,
  type ClusterInfo,
  type ClusterOverrides,
  clampConcurrency,
  DEFAULT_CONCURRENCY,
} from "./model";
import { toClusterInfo, toClusters, toEndpointId, toStringList } from "./store-shape";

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
    this.lastRefresh = typeof data.lastRefresh === "string" ? data.lastRefresh : undefined;
  }

  toJSON(): AksStoreModel {
    return {
      clientId: this.clientId,
      concurrency: this.concurrency,
      accountOrder: this.accountOrder,
      endpointId: this.endpointId,
      clusters: this.clusters,
      overrides: this.overrides,
      clusterInfo: this.clusterInfo,
      lastRefresh: this.lastRefresh,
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

  @action setLastRefresh(iso: string | undefined): void {
    this.lastRefresh = iso;
  }
}
