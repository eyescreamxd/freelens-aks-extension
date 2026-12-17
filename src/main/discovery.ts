import {
  type AksCluster,
  type ClusterInfo,
  type ClusterOverrides,
  clampConcurrency,
  type DiscoveryAccount,
  isTenantId,
  selectAccount,
  selectAuthMode,
  selectServerKind,
  type TenantStatus,
  wantsPublicFqdn,
} from "../common/model";
import { isClusterEndpoint } from "../common/store-shape";
import {
  type ArmClient,
  ArmError,
  type ArmSubscription,
  type ArmTenant,
  isAksResourceId,
  toAksCluster,
} from "./arm-client";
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
  /** Says which credential call Azure refused for which cluster, so a missing role can be found from the log. */
  log?: (message: string) => void;
}

const NO_ACCESS = "no access to cluster config";
const UNEXPECTED_SERVER = "Cluster credential names an unexpected server";
const SOME_SUBSCRIPTIONS_FAILED = "Some subscriptions could not be listed";

const isDenied = (e: unknown): e is ArmError => e instanceof ArmError && (e.status === 401 || e.status === 403);

/** Runs `fn` over `items` with at most `limit` calls in flight. */
async function mapLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(clampConcurrency(limit), items.length)) }, worker));
}

type Limit = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs the tasks given to it with at most `max` of them in flight; the others wait in call order. */
function limiter(max: number): Limit {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active < max) active++;
    // A finishing task hands its slot on directly, so `active` stays as it is.
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next === undefined) active--;
      else next();
    }
  };
}

/** Messages of our own that a failed credential fetch may carry: ARM's names a path and a status, never a token. */
const READABLE_FAILURES: readonly string[] = [
  "Cluster credential is not a valid kubeconfig",
  "Cluster credential has no cluster server",
  "Cluster credential has no certificate authority",
];

/** A plain message for a failed credential fetch; anything else is summarized, since it may quote the response. */
function fetchFailure(e: unknown): string {
  if (e instanceof ArmError || e instanceof NeedsSignInError) return e.message.slice(0, 300);
  if (e instanceof Error && READABLE_FAILURES.includes(e.message)) return e.message;
  return "Cluster configuration could not be fetched";
}

export class DiscoveryService {
  constructor(private readonly deps: DiscoveryDeps) {}

  async refresh(): Promise<DiscoveryResult> {
    const accounts = await this.deps.accounts();
    // One bound for every ARM listing of this refresh, across accounts and tenants.
    const limit = limiter(clampConcurrency(this.deps.concurrency));
    const perAccount = await Promise.all(accounts.map((a) => this.listAccount(a, limit)));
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

    // Every cluster without a stored server is asked again, a denied one too: a role granted since is picked up by
    // the next refresh, without a Refresh cluster config of each cluster.
    const pending = clusters.filter((c) => {
      const info = this.deps.getInfo(c.key);
      return info === undefined || Object.keys(info.endpoints).length === 0;
    });
    // One cluster's failure is recorded on that cluster and retried next refresh; the refresh itself goes on.
    await mapLimited(pending, this.deps.concurrency, (c) =>
      this.fetchConfig(c).catch((e: unknown) => {
        try {
          this.deps.setInfo(c.key, { endpoints: {}, error: fetchFailure(e), retry: true });
        } catch {
          // Storing the record failed too: the cluster stays unfetched and is tried again next refresh.
        }
      }),
    );

    return { clusters, accounts: perAccount.map((p) => p.account), incomplete };
  }

  /**
   * Forces a fresh listClusterUserCredential, ignoring cached endpoints and errors. Unlike a refresh, it fails on a
   * transient error or a sign-in request, so the user is not told the config was refreshed when it was not.
   */
  refreshClusterConfig(c: AksCluster): Promise<void> {
    return this.fetchConfig(c);
  }

  /**
   * Lists the account's tenants, then every tenant's subscriptions and every subscription's clusters in parallel, at
   * most `limit` ARM listings at once. The result keeps the listing order, whatever order the answers come in.
   */
  private async listAccount(
    acc: AccountInfo,
    limit: Limit,
  ): Promise<{ account: DiscoveryAccount; clusters: AksCluster[]; gaps: ListingGap[] }> {
    const account: DiscoveryAccount = { accountId: acc.accountId, username: acc.username, state: "ok", tenants: [] };
    const clusters: AksCluster[] = [];
    const gaps: ListingGap[] = [];
    const arm = this.deps.armFor(acc.accountId);
    let tenants: ArmTenant[];
    try {
      tenants = await limit(() => arm.listTenants());
    } catch (e) {
      account.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
      if (account.state === "error") account.error = "Could not list tenants";
      gaps.push({ accountId: acc.accountId });
      return { account, clusters, gaps };
    }
    const listed = tenants
      // ARM content is data: a tenant ID that is not a plain segment would reach URLs and file paths.
      .filter((t) => isTenantId(t.tenantId))
      // One spelling everywhere: on a case-insensitive file system two spellings would name the same kubeconfig.
      .map((t) => ({ ...t, tenantId: t.tenantId.toLowerCase() }));
    for (const tenant of await Promise.all(listed.map((t) => this.listTenant(acc.accountId, arm, t, limit)))) {
      account.tenants.push(tenant.status);
      clusters.push(...tenant.clusters);
      gaps.push(...tenant.gaps);
    }
    return { account, clusters, gaps };
  }

  private async listTenant(
    accountId: string,
    arm: ArmClient,
    t: ArmTenant,
    limit: Limit,
  ): Promise<{ status: TenantStatus; clusters: AksCluster[]; gaps: ListingGap[] }> {
    const status: TenantStatus = { tenantId: t.tenantId, displayName: t.displayName ?? "", state: "ok" };
    let subs: ArmSubscription[];
    try {
      subs = await limit(() => arm.listSubscriptions(t.tenantId));
    } catch (e) {
      status.state = e instanceof NeedsSignInError ? "needs-sign-in" : "error";
      if (status.state === "error") status.error = "Could not list subscriptions";
      return { status, clusters: [], gaps: [{ accountId, tenantId: t.tenantId }] };
    }
    const perSub = await Promise.all(
      subs.map(async (s): Promise<{ clusters: AksCluster[]; gap?: ListingGap }> => {
        try {
          const listed = await limit(() => arm.listManagedClusters(t.tenantId, s.subscriptionId));
          // The ID is joined onto the ARM origin for credential calls; a malformed one is dropped.
          const valid = listed.filter((m) => typeof m.id === "string" && isAksResourceId(m.id));
          return { clusters: valid.map((m) => toAksCluster(t, s, m, this.deps.clusterKey(m.id), accountId)) };
        } catch (e) {
          if (e instanceof NeedsSignInError) status.state = "needs-sign-in";
          else status.error = SOME_SUBSCRIPTIONS_FAILED;
          // Denied means the account no longer sees the subscription; anything else leaves its clusters unknown.
          if (isDenied(e)) return { clusters: [] };
          return { clusters: [], gap: { accountId, tenantId: t.tenantId, subscriptionId: s.subscriptionId } };
        }
      }),
    );
    return {
      status,
      clusters: perSub.flatMap((p) => p.clusters),
      gaps: perSub.flatMap((p) => (p.gap === undefined ? [] : [p.gap])),
    };
  }

  /**
   * Fetches server and CA once, as the account chosen for the cluster: the one that connects to it. Only the endpoint
   * of the response is kept; secrets are dropped. A denial is cached as no access; any other failure is thrown.
   */
  private async fetchConfig(c: AksCluster): Promise<void> {
    const overrides = this.deps.getOverrides(c.key);
    const kind = selectServerKind(c, overrides) ?? "public";
    const publicFqdn = wantsPublicFqdn(c, kind);
    const accountId = selectAccount(c, overrides);
    if (accountId === undefined) throw new Error("No signed-in Azure account can reach this cluster");
    const arm = this.deps.armFor(accountId);
    const store = (base64: string): void => {
      const { endpoint } = parseAksKubeconfig(base64);
      // The same check as on load, so a stored endpoint never disappears at the next start.
      if (!isClusterEndpoint(endpoint, c)) {
        this.deps.setInfo(c.key, { endpoints: {}, error: UNEXPECTED_SERVER });
        return;
      }
      this.deps.setInfo(c.key, { endpoints: { [kind]: endpoint } });
    };
    // Anything but a denial (a transient failure, an unreadable answer) propagates: refresh records it for a retry.
    const denied: string[] = [];
    try {
      store(await arm.listUserCredential(c.tenantId, c.resourceId, publicFqdn));
      return;
    } catch (e) {
      if (!isDenied(e)) throw e;
      denied.push(`listClusterUserCredential denied (${e.status})`);
    }
    if (selectAuthMode(c, overrides) === "admin") {
      try {
        store(await arm.listAdminCredential(c.tenantId, c.resourceId, publicFqdn));
        return;
      } catch (e) {
        if (!isDenied(e)) throw e;
        denied.push(`listClusterAdminCredential denied (${e.status})`);
      }
    }
    // Names the calls Azure refused: the role to ask for follows from them.
    const error = `${NO_ACCESS}: ${denied.join(", ")}`;
    this.deps.log?.(`[AKS-CONNECTOR]: config of cluster ${c.name}: ${error}`);
    this.deps.setInfo(c.key, { endpoints: {}, error });
  }
}
