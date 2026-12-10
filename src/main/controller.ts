import type { AksStatus } from "../common/ipc";
import type { AksCluster, DiscoveryAccount } from "../common/model";
import type { AccountInfo } from "./auth";
import type { AksCatalog } from "./catalog";
import type { DiscoveryService, ListingGap } from "./discovery";
import type { KubeconfigWriter } from "./kubeconfig";

const MAX_MESSAGE = 300;

/** A plain, bounded message for the UI. Our own errors never carry tokens, certificates or the nonce. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error) || error.message === "") return "Unexpected error";
  return error.message.length > MAX_MESSAGE ? `${error.message.slice(0, MAX_MESSAGE - 1)}…` : error.message;
}

function covers(gap: ListingGap, accountId: string, c: AksCluster): boolean {
  return (
    gap.accountId === accountId &&
    (gap.tenantId === undefined || gap.tenantId === c.tenantId) &&
    (gap.subscriptionId === undefined || gap.subscriptionId === c.subscriptionId)
  );
}

/**
 * Merges a refresh into the stored clusters: an account whose listing of a cluster's scope failed keeps the cluster as
 * before, since its absence there proves nothing. Only accounts that listed the scope and did not see it lose it.
 */
export function mergeIncomplete(
  previous: Record<string, AksCluster>,
  listed: AksCluster[],
  gaps: ListingGap[],
): Record<string, AksCluster> {
  const next: Record<string, AksCluster> = Object.fromEntries(listed.map((c) => [c.key, c]));
  if (gaps.length === 0) return next;
  for (const [key, before] of Object.entries(previous)) {
    const unknown = before.accountIds.filter((id) => gaps.some((g) => covers(g, id, before)));
    if (unknown.length === 0) continue;
    const now = Object.hasOwn(next, key) ? next[key] : undefined;
    if (now === undefined) {
      next[key] = { ...before, accountIds: unknown };
      continue;
    }
    // The stored sign-in order applies among the accounts that listed the cluster; accounts kept only by a gap go
    // last until their listing succeeds, so the connecting account is one known to see it.
    const accountIds = [
      ...before.accountIds.filter((id) => now.accountIds.includes(id)),
      ...now.accountIds.filter((id) => !before.accountIds.includes(id)),
      ...unknown.filter((id) => !now.accountIds.includes(id)),
    ];
    next[key] = { ...now, accountIds };
  }
  return next;
}

/** True when an account that saw the cluster before no longer does. */
function lostAccount(before: AksCluster, now: AksCluster): boolean {
  return before.accountIds.some((id) => !now.accountIds.includes(id));
}

export interface ControllerDeps {
  discovery: Pick<DiscoveryService, "refresh">;
  catalog: Pick<AksCatalog, "apply">;
  writer: Pick<KubeconfigWriter, "listKeys" | "remove">;
  store: {
    readonly clusters: Record<string, AksCluster>;
    setClusters(clusters: Record<string, AksCluster>): void;
    setLastRefresh(iso: string | undefined): void;
    readonly lastRefresh?: string;
  };
  initial: Pick<AksStatus, "storage" | "storageSource" | "helper" | "endpoint">;
  /**
   * Called with the keys of clusters whose admin cache must go: those a refresh no longer lists, and those an account
   * that saw them no longer sees (the cached secret may have come from it).
   */
  onClustersRemoved?: (keys: string[]) => Promise<void>;
  /** Decides whether file names compare case-insensitively (Windows, macOS). Default: the running platform. */
  platform?: NodeJS.Platform;
  now?: () => Date;
}

type Listener = (status: AksStatus) => void;

/** Owns the status shown in the UI and the one refresh pipeline: discovery, store, catalog, orphan cleanup. */
export class AksController {
  private state: AksStatus;
  private readonly listeners = new Set<Listener>();
  private current: Promise<void> | undefined;
  private pending: Promise<void> | undefined;
  /** The discovery run actually executing, as opposed to one waiting for an exclusive task. */
  private executing: Promise<void> | undefined;
  /** Held while an exclusive task runs; refreshes wait for it before they start. */
  private lock: Promise<void> | undefined;
  /** Bumped by every exclusive task, so a run that began before it drops its results. */
  private epoch = 0;
  /** Set on deactivation: no refresh starts, and a run in flight drops its results. */
  private disposed = false;
  /** Runs started so far; numbers the run that publishes. */
  private runs = 0;
  /** Accounts shown as being listed, with the number of runs started when they were signed in. */
  private readonly listing = new Map<string, number>();

  constructor(private readonly deps: ControllerDeps) {
    this.state = {
      ...deps.initial,
      accounts: [],
      lastRefresh: deps.store.lastRefresh,
      refreshing: false,
      signingIn: false,
    };
  }

  status(): AksStatus {
    return structuredClone(this.state);
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(patch: Partial<AksStatus>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.status();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // A listener (a closed renderer, say) must not break the state change.
      }
    }
  }

  /** Shows signed-in accounts before the first refresh, so labels and the UI have usernames. */
  seedAccounts(accounts: AccountInfo[]): void {
    this.update({
      accounts: accounts.map((a) => ({ accountId: a.accountId, username: a.username, state: "ok", tenants: [] })),
    });
  }

  /**
   * Shows an account that just signed in, marked as being listed, before the refresh that lists it. A refresh that
   * began before the sign-in does not drop it; the first one that began after it replaces the entry.
   */
  showSignedIn(info: AccountInfo): void {
    this.listing.set(info.accountId, this.runs);
    const shown = this.state.accounts.some((a) => a.accountId === info.accountId);
    const accounts = shown
      ? this.state.accounts.map((a) => (a.accountId === info.accountId ? { ...a, listing: true } : a))
      : [
          ...this.state.accounts,
          { accountId: info.accountId, username: info.username, state: "ok" as const, tenants: [], listing: true },
        ];
    this.update({ accounts });
  }

  /**
   * The accounts a run publishes: the listed ones, plus those signed in after the run began (still being listed).
   * Accounts signed in before it began are settled by it, listed or not.
   */
  private settleListing(started: number, listed: DiscoveryAccount[]): DiscoveryAccount[] {
    const later = this.state.accounts.filter((a) => {
      const since = this.listing.get(a.accountId);
      return since !== undefined && since >= started;
    });
    for (const [id, since] of this.listing) if (since < started) this.listing.delete(id);
    const ids = new Set(listed.map((a) => a.accountId));
    return [...listed, ...later.filter((a) => !ids.has(a.accountId))];
  }

  /** After a failed run: what it was to list is no longer shown as being listed. */
  private stopListing(started: number): void {
    const settled = [...this.listing].filter(([, since]) => since < started).map(([id]) => id);
    if (settled.length === 0) return;
    for (const id of settled) this.listing.delete(id);
    this.state = {
      ...this.state,
      accounts: this.state.accounts.map((a) => {
        if (!settled.includes(a.accountId)) return a;
        const { listing: _, ...rest } = a;
        return rest;
      }),
    };
  }

  usernameOf(accountId: string): string {
    return this.state.accounts.find((a) => a.accountId === accountId)?.username ?? "";
  }

  markNeedsSignIn(accountId: string | undefined, tenantId?: string): void {
    if (accountId === undefined) return;
    const accounts = this.state.accounts.map((a): DiscoveryAccount => {
      if (a.accountId !== accountId) return a;
      const tenant = tenantId === undefined ? undefined : a.tenants.find((t) => t.tenantId === tenantId);
      if (tenant === undefined) return { ...a, state: "needs-sign-in" };
      return {
        ...a,
        tenants: a.tenants.map((t) => (t === tenant ? { ...t, state: "needs-sign-in" } : t)),
      };
    });
    this.update({ accounts });
  }

  /** The account, or its tenant, was last seen asking for a new sign-in. Reads the live state, no copy. */
  needsSignIn(accountId: string, tenantId: string): boolean {
    const account = this.state.accounts.find((a) => a.accountId === accountId);
    if (account === undefined) return false;
    if (account.state === "needs-sign-in") return true;
    return account.tenants.some((t) => t.tenantId === tenantId && t.state === "needs-sign-in");
  }

  dropAccount(accountId: string): void {
    this.listing.delete(accountId);
    this.update({ accounts: this.state.accounts.filter((a) => a.accountId !== accountId) });
  }

  /**
   * Runs `task` with no refresh executing or publishing: it waits for the run in flight (whose results are then
   * dropped), and refreshes requested meanwhile start only after `task`, so they read the state it left.
   */
  async exclusive<T>(task: () => Promise<T>): Promise<T> {
    while (this.lock) await this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.epoch++;
    try {
      await this.executing?.catch(() => undefined);
      return await task();
    } finally {
      this.lock = undefined;
      release();
    }
  }

  /** Stops the pipeline on deactivation: no refresh starts any more, and a run in flight drops its results. */
  dispose(): void {
    this.disposed = true;
    this.epoch++;
  }

  /** Joins the refresh in flight, or starts one. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.current ?? this.start();
  }

  /** Guarantees a refresh that starts after this call, e.g. after a sign-in; callers meanwhile share it. */
  refreshAfterChange(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.current === undefined) return this.start();
    this.pending ??= this.current
      .catch(() => undefined)
      .then(() => {
        this.pending = undefined;
        return this.refresh();
      });
    return this.pending;
  }

  /** Rewrites the kubeconfig of every stored cluster, then removes files of clusters no longer stored. */
  async applyAll(): Promise<void> {
    // A late step of a deactivated instance must not touch the store or files the next instance now owns.
    if (this.disposed) return;
    await this.deps.catalog.apply(Object.values(this.deps.store.clusters));
    await this.cleanupOrphans();
  }

  /**
   * With no account signed in (none yet, or a cache that could not be read), the stored list has no account that
   * could refresh or connect it: its entities, kubeconfigs and admin cache go, as after the last sign-out.
   */
  async forgetClusters(): Promise<void> {
    if (this.disposed) return;
    const forgotten = Object.keys(this.deps.store.clusters);
    this.deps.store.setClusters({});
    try {
      await this.applyAll();
    } finally {
      // The store no longer lists them, so a later run could not find them again: forget their admin cache now.
      if (forgotten.length > 0) await this.deps.onClustersRemoved?.(forgotten);
    }
  }

  /** Removes every file that is not the one of a stored cluster: its key under its own tenant. */
  async cleanupOrphans(): Promise<void> {
    const known = this.deps.store.clusters;
    const platform = this.deps.platform ?? process.platform;
    const fold = (s: string): string => (platform === "win32" || platform === "darwin" ? s.toLowerCase() : s);
    for (const { tenantId, clusterKey } of await this.deps.writer.listKeys()) {
      const owner = Object.hasOwn(known, clusterKey) ? known[clusterKey] : undefined;
      // On a case-insensitive file system, removing another spelling of the owner's tenant would delete its file.
      if (owner === undefined || fold(owner.tenantId) !== fold(tenantId)) {
        await this.deps.writer.remove(tenantId, clusterKey);
      }
    }
  }

  private start(): Promise<void> {
    const run: Promise<void> = this.afterLock().finally(() => {
      if (this.current === run) this.current = undefined;
    });
    this.current = run;
    return run;
  }

  private async afterLock(): Promise<void> {
    while (this.lock) await this.lock;
    if (this.disposed) return;
    const executing = this.run();
    this.executing = executing;
    try {
      await executing;
    } finally {
      if (this.executing === executing) this.executing = undefined;
    }
  }

  private async run(): Promise<void> {
    const epoch = this.epoch;
    const started = ++this.runs;
    this.update({ refreshing: true });
    try {
      const result = await this.deps.discovery.refresh();
      if (epoch !== this.epoch) {
        // An exclusive task (a sign-out) or deactivation came meanwhile: these results predate it.
        this.stopListing(started);
        this.update({ refreshing: false });
        return;
      }
      const lastRefresh = (this.deps.now?.() ?? new Date()).toISOString();
      const next = mergeIncomplete(this.deps.store.clusters, result.clusters, result.incomplete ?? []);
      const vanished = Object.entries(this.deps.store.clusters)
        .filter(([key, before]) => !Object.hasOwn(next, key) || lostAccount(before, next[key]))
        .map(([key]) => key);
      this.deps.store.setClusters(next);
      this.deps.store.setLastRefresh(lastRefresh);
      // Labels read usernames, so accounts go first.
      this.state = { ...this.state, accounts: this.settleListing(started, result.accounts), lastRefresh };
      try {
        await this.applyAll();
      } finally {
        // A deleted cluster, one the accounts lost access to, or one an account no longer sees keeps no admin secret
        // behind, even when the apply failed: the next run compares against the stored list and would not see it.
        if (vanished.length > 0) await this.deps.onClustersRemoved?.(vanished);
      }
      this.update({ refreshing: false, error: undefined });
    } catch (error) {
      this.stopListing(started);
      // An overtaken run's error is about state that no longer exists: do not show it.
      this.update(epoch === this.epoch ? { refreshing: false, error: errorMessage(error) } : { refreshing: false });
      throw error;
    }
  }
}
