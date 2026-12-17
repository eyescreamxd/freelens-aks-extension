import { type AksStatus, type EventEntry, IPC, type IpcResult } from "../common/ipc";
import { isDnsHostname, isTenantId, isValidClientId, isValidConcurrency } from "../common/model";
import { toOverrides } from "../common/store-shape";
import { NeedsSignInError } from "./auth";
import { errorMessage } from "./controller";

import type { AksCluster, ClusterOverrides } from "../common/model";
import type { AccountInfo, AuthService } from "./auth";
import type { CredentialBroker } from "./broker";
import type { AksCatalog } from "./catalog";
import type { AksController } from "./controller";
import type { DiscoveryService } from "./discovery";
import type { SecretStore } from "./secret-store";

/** An interactive sign-in gives up after this; MSAL's loopback listener cannot be cancelled and may stay open. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export const RESET_ADMIN_NOTE = "Admin credentials cleared; takes effect after reconnect";
const UNAVAILABLE = "Secure storage is unavailable";

export interface HandlerDeps {
  controller: Pick<
    AksController,
    | "status"
    | "update"
    | "refresh"
    | "refreshAfterChange"
    | "applyAll"
    | "cleanupOrphans"
    | "markNeedsSignIn"
    | "showSignedIn"
    | "dropAccount"
    | "exclusive"
  >;
  auth: Pick<AuthService, "addAccount" | "signInTenant" | "signOut">;
  discovery: Pick<DiscoveryService, "refreshClusterConfig">;
  broker: Pick<CredentialBroker, "resetAdmin" | "invalidateAll" | "withAdminWritesBlocked">;
  catalog: Pick<AksCatalog, "clear">;
  secrets: Pick<SecretStore, "rotateNonce" | "deleteAdmin">;
  store: {
    readonly clusters: Record<string, AksCluster>;
    setClusters(clusters: Record<string, AksCluster>): void;
    setOverrides(key: string, overrides: ClusterOverrides | undefined): void;
    setClientId(clientId: string): void;
    setConcurrency(concurrency: number): void;
  };
  /** Hands a rotated nonce to the helper server and the kubeconfig writer. */
  setNonce: (nonce: string) => void;
  /** Drops per-account caches, such as the account's ARM client. */
  forgetAccount: (accountId: string) => void;
  signInTimeoutMs?: number;
  diagnostics: Diagnostics;
}

/** The recent events of the extension and the folder of the host's logs. Neither needs secure storage. */
export interface Diagnostics {
  events: () => EventEntry[];
  openLogFolder: () => Promise<void>;
}

/** One function per IPC channel. Arguments come from the renderer, so each is checked. Nothing throws. */
export interface AksHandlers {
  status(): Promise<IpcResult<AksStatus>>;
  addAccount(): Promise<IpcResult>;
  signInTenant(accountId: unknown, tenantId: unknown): Promise<IpcResult>;
  signOut(accountId: unknown): Promise<IpcResult>;
  refresh(): Promise<IpcResult>;
  refreshCluster(clusterKey: unknown): Promise<IpcResult>;
  resetAdmin(clusterKey: unknown): Promise<IpcResult<string>>;
  setOverrides(clusterKey: unknown, overrides: unknown): Promise<IpcResult>;
  setClientId(clientId: unknown): Promise<IpcResult>;
  setConcurrency(concurrency: unknown): Promise<IpcResult>;
  cancelSignIn(): Promise<IpcResult>;
  events(): Promise<IpcResult<EventEntry[]>>;
  openLogFolder(): Promise<IpcResult>;
}

/**
 * Stores the client ID that the next activation signs in with. Main is the only writer of the store: the host syncs it
 * as a whole model and the last writer wins, so a renderer write could roll back newer clusters, infos and overrides.
 */
function storeClientId(store: { setClientId(clientId: string): void }, clientId: unknown): void {
  if (typeof clientId !== "string" || !isValidClientId(clientId)) throw new Error("Invalid client ID");
  store.setClientId(clientId);
}

/** Stores the number of parallel credential calls that the next activation's refreshes use. */
function storeConcurrency(store: { setConcurrency(concurrency: number): void }, concurrency: unknown): void {
  if (!isValidConcurrency(concurrency)) {
    throw new Error("Parallel credential calls must be a whole number from 1 to 16");
  }
  store.setConcurrency(concurrency);
}

/** The settings both handler sets can store: neither needs secure storage. */
type SettingsStore = { setClientId(clientId: string): void; setConcurrency(concurrency: number): void };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

export function createHandlers(deps: HandlerDeps): AksHandlers {
  const { controller, store } = deps;
  const timeoutMs = deps.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS;
  let signingIn = false;
  /** Ends the wait of the sign-in in progress; undefined when none is. */
  let cancelSignIn: (() => void) | undefined;

  const run = async <T>(task: () => Promise<T>): Promise<IpcResult<T>> => {
    try {
      return { ok: true, value: await task() };
    } catch (error) {
      if (error instanceof NeedsSignInError) controller.markNeedsSignIn(error.accountId, error.tenantId);
      return { ok: false, error: errorMessage(error) };
    }
  };

  const knownCluster = (key: unknown): AksCluster => {
    if (!isNonEmptyString(key) || !Object.hasOwn(store.clusters, key)) throw new Error("Unknown cluster");
    return store.clusters[key];
  };

  /**
   * Removes the account from every cluster and drops the clusters no account sees any more. Returns the keys of every
   * cluster the account saw: its admin secret may have come from that account, so it goes even when others remain.
   */
  const pruneAccount = (accountId: string): string[] => {
    const kept: Record<string, AksCluster> = {};
    const affected: string[] = [];
    for (const [key, c] of Object.entries(store.clusters)) {
      const accountIds = c.accountIds.filter((id) => id !== accountId);
      if (accountIds.length !== c.accountIds.length) affected.push(key);
      if (accountIds.length > 0) kept[key] = accountIds.length === c.accountIds.length ? c : { ...c, accountIds };
    }
    store.setClusters(kept);
    return affected;
  };

  /**
   * One interactive sign-in at a time, bounded by a timeout and ended early by a cancel; then a refresh that sees the
   * result. MSAL cannot abort its browser sign-in, so a cancel or a timeout only stops the wait.
   */
  const interactive = async (signIn: () => Promise<AccountInfo | undefined>): Promise<void> => {
    if (signingIn) throw new Error("Sign-in already in progress");
    signingIn = true;
    // The accounts before this sign-in: a late completion may only bring one of these back.
    const known = new Set(controller.status().accounts.map((account) => account.accountId));
    controller.update({ signingIn: true });
    const attempt = signIn();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const cancelled = new Promise<"cancelled">((resolve) => {
      cancelSignIn = () => resolve("cancelled");
    });
    let info: AccountInfo | undefined;
    try {
      const outcome = await Promise.race([attempt, timeout, cancelled]);
      if (outcome === "timeout" || outcome === "cancelled") {
        // MSAL keeps its loopback listener open after this, so anyone who learned the sign-in URL (on Linux, another OS
        // account can read it from the browser's command line) could still finish it with their own account. A late
        // completion therefore only brings back an account that was signed in before; a new one is signed out again.
        attempt.then(
          async (info): Promise<void> => {
            if (info === undefined) return;
            if (!known.has(info.accountId)) {
              await handlers.signOut(info.accountId);
              return;
            }
            controller.showSignedIn(info);
            await controller.refreshAfterChange().catch(() => undefined);
          },
          () => undefined,
        );
        throw new Error(outcome === "timeout" ? "Sign-in timed out" : "Sign-in cancelled");
      }
      info = outcome;
    } finally {
      clearTimeout(timer);
      cancelSignIn = undefined;
      signingIn = false;
      controller.update({ signingIn: false });
    }
    // Shown at once: the refresh that lists its tenants and clusters can take a while.
    if (info !== undefined) controller.showSignedIn(info);
    await controller.refreshAfterChange();
  };

  const handlers: AksHandlers = {
    status: () => run(async () => controller.status()),

    addAccount: () => run(() => interactive(() => deps.auth.addAccount())),

    signInTenant: (accountId, tenantId) =>
      run(async () => {
        // The tenant goes into the authority URL: a GUID or a domain name, never a path or a reserved word.
        if (!isNonEmptyString(accountId) || !(isTenantId(tenantId) || isDnsHostname(tenantId))) {
          throw new Error("Invalid arguments");
        }
        await interactive(() => deps.auth.signInTenant(accountId, tenantId));
      }),

    signOut: (accountId) =>
      run(async () => {
        if (!isNonEmptyString(accountId)) throw new Error("Invalid arguments");
        // Exclusive: a refresh that read the accounts before the sign-out must not bring them back.
        const last = await controller.exclusive(() =>
          // No admin fetch, in flight or starting meanwhile, may write its secret back after the keys are deleted.
          deps.broker.withAdminWritesBlocked(async () => {
            const { last } = await deps.auth.signOut(accountId);
            deps.forgetAccount(accountId);
            if (last) {
              store.setClusters({});
              // Removal only: works without a nonce, which signOut has just deleted with all other secrets.
              await deps.catalog.clear();
              // Undefined from a sealed instance, whose server has stopped.
              const rotated: string | undefined = await deps.secrets.rotateNonce();
              if (rotated !== undefined) deps.setNonce(rotated);
              await controller.cleanupOrphans();
              controller.update({ accounts: [] });
              return last;
            }
            controller.dropAccount(accountId);
            // Local first, so a failing refresh below cannot leave the account's clusters or admin cache usable.
            for (const key of pruneAccount(accountId)) await deps.secrets.deleteAdmin(key);
            try {
              await controller.applyAll();
            } catch (error) {
              // The catalog removes before it needs the endpoint, so the sign-out is done; the status says what failed.
              controller.update({ error: errorMessage(error) });
            }
            return last;
          }),
        );
        if (last) return;
        // The refresh stores the clusters the other accounts still see, applies the catalog and drops the admin
        // cache of the clusters that vanished.
        // The controller puts a refresh failure into the status; the sign-out itself has succeeded.
        await controller.refreshAfterChange().catch(() => undefined);
      }),

    refresh: () => run(() => controller.refresh()),

    refreshCluster: (clusterKey) =>
      run(async () => {
        const cluster = knownCluster(clusterKey);
        // The cluster's endpoints are about to change: no admin fetch begun before may store its result.
        deps.broker.invalidateAll();
        await deps.broker.resetAdmin(cluster.key);
        await deps.discovery.refreshClusterConfig(cluster);
        await controller.applyAll();
      }),

    resetAdmin: (clusterKey) =>
      run(async () => {
        await deps.broker.resetAdmin(knownCluster(clusterKey).key);
        return RESET_ADMIN_NOTE;
      }),

    setOverrides: (clusterKey, overrides) =>
      run(async () => {
        const cluster = knownCluster(clusterKey);
        const next = toOverrides(overrides);
        if (next?.accountId !== undefined && !cluster.accountIds.includes(next.accountId)) {
          throw new Error("The account does not see this cluster");
        }
        store.setOverrides(cluster.key, next);
        // Rewrites only files whose content changed, e.g. a new server; no ARM call.
        await controller.applyAll();
      }),

    // Read at activation only: no kubeconfig, catalog or ARM work, so no exclusive section either.
    setClientId: (clientId) => run(async () => storeClientId(store, clientId)),

    setConcurrency: (concurrency) => run(async () => storeConcurrency(store, concurrency)),

    cancelSignIn: () => run(async () => cancelSignIn?.()),

    events: () => run(async () => deps.diagnostics.events()),

    openLogFolder: () => run(() => deps.diagnostics.openLogFolder()),
  };
  return handlers;
}

/**
 * Handlers for a host without usable secure storage, or a failed activation: status only, everything else refused.
 * Given the loaded store, the settings can still be saved; a failed activation may have no store, and refuses them.
 */
export function createUnavailableHandlers(
  status: () => AksStatus,
  reason: string = UNAVAILABLE,
  store?: SettingsStore,
  diagnostics?: Diagnostics,
): AksHandlers {
  const refuse = async (): Promise<IpcResult<never>> => ({ ok: false, error: reason });
  /** Runs a settings write on the loaded store; without one (a failed activation) it is refused. */
  const setting =
    <A>(write: (store: SettingsStore, value: A) => void) =>
    async (value: A): Promise<IpcResult> => {
      if (store === undefined) return refuse();
      try {
        write(store, value);
        return { ok: true, value: undefined };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    };
  return {
    status: async () => ({ ok: true, value: status() }),
    addAccount: refuse,
    signInTenant: refuse,
    signOut: refuse,
    refresh: refuse,
    refreshCluster: refuse,
    resetAdmin: refuse,
    setOverrides: refuse,
    setClientId: setting(storeClientId),
    setConcurrency: setting(storeConcurrency),
    cancelSignIn: refuse,
    events: async () => ({ ok: true, value: diagnostics?.events() ?? [] }),
    openLogFolder: async () => {
      if (diagnostics === undefined) return refuse();
      try {
        await diagnostics.openLogFolder();
        return { ok: true, value: undefined };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  };
}

export type Handle = (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => void;

/** Every request channel of `IPC` (all but the `statusChanged` broadcast) with the handler that answers it. */
export function handlerEntries(
  handlers: AksHandlers,
): Array<[string, (event: unknown, ...args: unknown[]) => Promise<unknown>]> {
  return [
    [IPC.status, () => handlers.status()],
    [IPC.addAccount, () => handlers.addAccount()],
    [IPC.signInTenant, (_event, accountId, tenantId) => handlers.signInTenant(accountId, tenantId)],
    [IPC.signOut, (_event, accountId) => handlers.signOut(accountId)],
    [IPC.refresh, () => handlers.refresh()],
    [IPC.refreshCluster, (_event, clusterKey) => handlers.refreshCluster(clusterKey)],
    [IPC.resetAdmin, (_event, clusterKey) => handlers.resetAdmin(clusterKey)],
    [IPC.setOverrides, (_event, clusterKey, overrides) => handlers.setOverrides(clusterKey, overrides)],
    [IPC.setClientId, (_event, clientId) => handlers.setClientId(clientId)],
    [IPC.setConcurrency, (_event, concurrency) => handlers.setConcurrency(concurrency)],
    [IPC.cancelSignIn, () => handlers.cancelSignIn()],
    [IPC.events, () => handlers.events()],
    [IPC.openLogFolder, () => handlers.openLogFolder()],
  ];
}
