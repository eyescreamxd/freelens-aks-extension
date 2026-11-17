import type { ClusterOverrides, DiscoveryAccount } from "./model";

/** Channels between the renderer and the main entry, prefixed per extension by the host. */
export const IPC = {
  status: "aks:status",
  addAccount: "aks:add-account",
  signInTenant: "aks:sign-in-tenant",
  signOut: "aks:sign-out" /* (accountId) */,
  refresh: "aks:refresh",
  refreshCluster: "aks:refresh-cluster",
  resetAdmin: "aks:reset-admin",
  setOverrides: "aks:set-overrides",
  statusChanged: "aks:status-changed",
} as const;

export interface AksStatus {
  storage: "available" | "unavailable";
  /** Where secrets live: the host's Credentials or the extension's safeStorage file. */
  storageSource?: "host" | "safeStorage";
  helper: "ok" | "failed";
  /** The local credential endpoint the exec helper talks to. */
  endpoint: "ok" | "failed" | "stopped";
  accounts: DiscoveryAccount[];
  lastRefresh?: string;
  refreshing: boolean;
  signingIn: boolean;
  error?: string;
  /** Informational event, such as an endpoint reassigned after a conflict. */
  notice?: string;
}

/**
 * What every handler returns. Electron passes only the message of a thrown error to the renderer, so handlers never
 * throw; `error` is a plain message without tokens, certificates or the nonce.
 */
export type IpcResult<T = void> = { ok: true; value: T } | { ok: false; error: string };

/** Arguments of the `setOverrides` channel. */
export interface SetOverridesArgs {
  clusterKey: string;
  overrides: ClusterOverrides | undefined;
}
