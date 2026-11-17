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

  fromStore(data: Partial<AksStoreModel>): void {
    this.clientId = data.clientId ?? AZURE_CLI_CLIENT_ID;
    // The store file is user-writable and has no UI for this value, so it is clamped on every load.
    this.concurrency = clampConcurrency(data.concurrency);
    this.accountOrder = data.accountOrder ?? [];
    this.endpointId = data.endpointId;
    this.clusters = data.clusters ?? {};
    this.overrides = data.overrides ?? {};
    this.clusterInfo = data.clusterInfo ?? {};
    this.lastRefresh = data.lastRefresh;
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

  @action setClusters(clusters: Record<string, AksCluster>): void {
    this.clusters = clusters;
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
