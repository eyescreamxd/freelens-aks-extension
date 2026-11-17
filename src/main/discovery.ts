import {
  type AksCluster,
  type ClusterInfo,
  type ClusterOverrides,
  clampConcurrency,
  type DiscoveryAccount,
  isTenantId,
  selectAuthMode,
  selectServerKind,
  type TenantStatus,
} from "../common/model";
import { isClusterEndpoint } from "../common/store-shape";
import { type ArmClient, ArmError, isAksResourceId, toAksCluster } from "./arm-client";
import { type AccountInfo, NeedsSignInError } from "./auth";
import { parseAksKubeconfig } from "./kubeconfig";

export type { DiscoveryAccount, TenantStatus } from "../common/model";

/** A listing that failed: an account's tenants, a tenant's subscriptions, or a subscription's clusters. */
export interface ListingGap {
  accountId: string;
  tenantId?: string;
  subscriptionId?: string;
}

export interface DiscoveryResult {
  /** Merged by key; accountIds are the union in sign-in order. */
  clusters: AksCluster[];
  accounts: DiscoveryAccount[];
  /** Scopes whose clusters are unknown this time, so a missing cluster there has not vanished. */
  incomplete?: ListingGap[];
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
const UNEXPECTED_SERVER = "Cluster credential names an unexpected server";
const SOME_SUBSCRIPTIONS_FAILED = "Some subscriptions could not be listed";

const isDenied = (e: unknown): boolean => e instanceof ArmError && (e.status === 401 || e.status === 403);

/** Runs `fn` over `items` with at most `limit` calls in flight. */
async function mapLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(clampConcurrency(limit), items.length)) }, worker));
}

export class DiscoveryService {
  constructor(private readonly deps: DiscoveryDeps) {}

  async refresh(): Promise<DiscoveryResult> {
    const accounts = await this.deps.accounts();
    const perAccount = await Promise.all(accounts.map((a) => this.listAccount(a)));
    const incomplete = perAccount.flatMap((p) => p.gaps);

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
    // One cluster's failure leaves only that cluster uncached (retried next refresh), not the whole refresh failed.
    await mapLimited(pending, this.deps.concurrency, (c) => this.fetchConfig(c).catch(() => undefined));

    return { clusters, accounts: perAccount.map((p) => p.account), incomplete };
  }

  /**
   * Forces a fresh listClusterUserCredential, ignoring cached endpoints and errors. Unlike a refresh, it fails on a
   * transient error or a sign-in request, so the user is not told the config was refreshed when it was not.
   */
  refreshClusterConfig(c: AksCluster): Promise<void> {
    return this.fetchConfig(c, true);
  }

  private async listAccount(
    acc: AccountInfo,
  ): Promise<{ account: DiscoveryAccount; clusters: AksCluster[]; gaps: ListingGap[] }> {
    const account: DiscoveryAccount = { accountId: acc.accountId, username: acc.username, state: "ok", tenants: [] };
    const clusters: AksCluster[] = [];
    const gaps: ListingGap[] = [];
    const arm = this.deps.armFor(acc.accountId);
    let tenants;
    try {
      tenants = await arm.listTenants();
    } catch (e) {
      account.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
      if (account.state === "error") account.error = "Could not list tenants";
      gaps.push({ accountId: acc.accountId });
      return { account, clusters, gaps };
    }
    for (const listed of tenants) {
      // ARM content is data: a tenant ID that is not a plain segment would reach URLs and file paths.
      if (!isTenantId(listed.tenantId)) continue;
      // One spelling everywhere: on a case-insensitive file system two spellings would name the same kubeconfig.
      const t = { ...listed, tenantId: listed.tenantId.toLowerCase() };
      const status: TenantStatus = { tenantId: t.tenantId, displayName: t.displayName ?? "", state: "ok" };
      account.tenants.push(status);
      let subs;
      try {
        subs = await arm.listSubscriptions(t.tenantId);
      } catch (e) {
        status.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
        if (status.state === "error") status.error = "Could not list subscriptions";
        gaps.push({ accountId: acc.accountId, tenantId: t.tenantId });
        continue;
      }
      for (const s of subs) {
        try {
          for (const m of await arm.listManagedClusters(t.tenantId, s.subscriptionId)) {
            // The ID is joined onto the ARM origin for credential calls; a malformed one is dropped.
            if (typeof m.id !== "string" || !isAksResourceId(m.id)) continue;
            clusters.push(toAksCluster(t, s, m, this.deps.clusterKey(m.id), acc.accountId));
          }
        } catch (e) {
          if (e instanceof NeedsSignInError) status.state = "needs-sign-in";
          else status.error = SOME_SUBSCRIPTIONS_FAILED;
          // Denied means the account no longer sees the subscription; anything else leaves its clusters unknown.
          if (!isDenied(e))
            gaps.push({ accountId: acc.accountId, tenantId: t.tenantId, subscriptionId: s.subscriptionId });
        }
      }
    }
    return { account, clusters, gaps };
  }

  /** Fetches server and CA once. Only the endpoint of the response is kept; secrets are dropped. */
  /** `strict`: rethrow failures other than a denial instead of leaving the cluster for the next refresh. */
  private async fetchConfig(c: AksCluster, strict = false): Promise<void> {
    const overrides = this.deps.getOverrides(c.key);
    const kind = selectServerKind(c, overrides) ?? "public";
    const arm = this.deps.armFor(c.accountIds[0]);
    const store = (base64: string): void => {
      const { endpoint } = parseAksKubeconfig(base64);
      // The same check as on load, so a stored endpoint never disappears at the next start.
      if (!isClusterEndpoint(endpoint, c)) {
        this.deps.setInfo(c.key, { endpoints: {}, error: UNEXPECTED_SERVER });
        return;
      }
      this.deps.setInfo(c.key, { endpoints: { [kind]: endpoint } });
    };
    try {
      store(await arm.listUserCredential(c.tenantId, c.resourceId, kind));
      return;
    } catch (e) {
      if (!isDenied(e)) {
        if (strict) throw e;
        return; // transient or unparsable: cache nothing, retry on next refresh
      }
    }
    if (selectAuthMode(c, overrides) === "admin") {
      try {
        store(await arm.listAdminCredential(c.tenantId, c.resourceId, kind));
        return;
      } catch (e) {
        if (!isDenied(e)) {
          if (strict) throw e;
          return;
        }
      }
    }
    this.deps.setInfo(c.key, { endpoints: {}, error: NO_ACCESS });
  }
}
