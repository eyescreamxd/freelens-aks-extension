import {
  type AksCluster,
  type ClusterInfo,
  type ClusterOverrides,
  selectAuthMode,
  selectServerKind,
} from "../common/model";
import { type ArmClient, ArmError, toAksCluster } from "./arm-client";
import { type AccountInfo, NeedsSignInError } from "./auth";
import { parseAksKubeconfig } from "./kubeconfig";

export interface TenantStatus {
  tenantId: string;
  displayName: string;
  state: "ok" | "needs-sign-in" | "error";
  error?: string;
}

export interface DiscoveryAccount {
  accountId: string;
  username: string;
  state: "ok" | "needs-sign-in" | "error";
  error?: string;
  tenants: TenantStatus[];
}

export interface DiscoveryResult {
  /** Merged by key; accountIds are the union in sign-in order. */
  clusters: AksCluster[];
  accounts: DiscoveryAccount[];
}

export interface DiscoveryDeps {
  accounts: () => Promise<AccountInfo[]>;
  armFor: (accountId: string) => ArmClient;
  clusterKey: (resourceId: string) => string;
  concurrency: number;
  getInfo: (key: string) => ClusterInfo | undefined;
  setInfo: (key: string, v: ClusterInfo) => void;
  getOverrides: (key: string) => ClusterOverrides | undefined;
}

const NO_ACCESS = "no access to cluster config";
const SOME_SUBSCRIPTIONS_FAILED = "Some subscriptions could not be listed";

const isDenied = (e: unknown): boolean => e instanceof ArmError && (e.status === 401 || e.status === 403);

/** Runs `fn` over `items` with at most `limit` calls in flight. */
async function mapLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

export class DiscoveryService {
  constructor(private readonly deps: DiscoveryDeps) {}

  async refresh(): Promise<DiscoveryResult> {
    const accounts = await this.deps.accounts();
    const perAccount = await Promise.all(accounts.map((a) => this.listAccount(a)));

    const merged = new Map<string, AksCluster>();
    for (const { clusters } of perAccount) {
      for (const c of clusters) {
        const existing = merged.get(c.key);
        if (existing === undefined) merged.set(c.key, { ...c, accountIds: [...c.accountIds] });
        else for (const id of c.accountIds) if (!existing.accountIds.includes(id)) existing.accountIds.push(id);
      }
    }
    const clusters = [...merged.values()];

    const pending = clusters.filter((c) => {
      const info = this.deps.getInfo(c.key);
      return info === undefined || (Object.keys(info.endpoints).length === 0 && info.error === undefined);
    });
    await mapLimited(pending, this.deps.concurrency, (c) => this.fetchConfig(c));

    return { clusters, accounts: perAccount.map((p) => p.account) };
  }

  /** Forces a fresh listClusterUserCredential, ignoring cached endpoints and errors. */
  refreshClusterConfig(c: AksCluster): Promise<void> {
    return this.fetchConfig(c);
  }

  private async listAccount(acc: AccountInfo): Promise<{ account: DiscoveryAccount; clusters: AksCluster[] }> {
    const account: DiscoveryAccount = { accountId: acc.accountId, username: acc.username, state: "ok", tenants: [] };
    const clusters: AksCluster[] = [];
    const arm = this.deps.armFor(acc.accountId);
    let tenants;
    try {
      tenants = await arm.listTenants();
    } catch (e) {
      account.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
      if (account.state === "error") account.error = "Could not list tenants";
      return { account, clusters };
    }
    for (const t of tenants) {
      const status: TenantStatus = { tenantId: t.tenantId, displayName: t.displayName, state: "ok" };
      account.tenants.push(status);
      let subs;
      try {
        subs = await arm.listSubscriptions(t.tenantId);
      } catch (e) {
        status.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
        if (status.state === "error") status.error = "Could not list subscriptions";
        continue;
      }
      for (const s of subs) {
        try {
          for (const m of await arm.listManagedClusters(t.tenantId, s.subscriptionId)) {
            clusters.push(toAksCluster(t, s, m, this.deps.clusterKey(m.id), acc.accountId));
          }
        } catch (e) {
          if (e instanceof NeedsSignInError) status.state = "needs-sign-in";
          else status.error = SOME_SUBSCRIPTIONS_FAILED;
        }
      }
    }
    return { account, clusters };
  }

  /** Fetches server and CA once. Only the endpoint of the response is kept; secrets are dropped. */
  private async fetchConfig(c: AksCluster): Promise<void> {
    const overrides = this.deps.getOverrides(c.key);
    const kind = selectServerKind(c, overrides) ?? "public";
    const arm = this.deps.armFor(c.accountIds[0]);
    const store = (base64: string): void => {
      const { endpoint } = parseAksKubeconfig(base64);
      this.deps.setInfo(c.key, { endpoints: { [kind]: endpoint } });
    };
    try {
      store(await arm.listUserCredential(c.tenantId, c.resourceId, kind));
      return;
    } catch (e) {
      if (!isDenied(e)) return; // transient or unparsable: cache nothing, retry on next refresh
    }
    if (selectAuthMode(c, overrides) === "admin") {
      try {
        store(await arm.listAdminCredential(c.tenantId, c.resourceId, kind));
        return;
      } catch (e) {
        if (!isDenied(e)) return;
      }
    }
    this.deps.setInfo(c.key, { endpoints: {}, error: NO_ACCESS });
  }
}
