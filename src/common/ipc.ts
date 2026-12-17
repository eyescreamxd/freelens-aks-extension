import type { DiscoveryAccount } from "./model";

/** Channels between the renderer and the main entry, prefixed per extension by the host. */
export const IPC = {
  status: "aks:status",
  addAccount: "aks:add-account",
  signInTenant: "aks:sign-in-tenant",
  cancelSignIn: "aks:cancel-sign-in",
  events: "aks:events",
  openLogFolder: "aks:open-log-folder",
  signOut: "aks:sign-out" /* (accountId) */,
  refresh: "aks:refresh",
  refreshCluster: "aks:refresh-cluster",
  resetAdmin: "aks:reset-admin",
  setOverrides: "aks:set-overrides",
  setClientId: "aks:set-client-id",
  setConcurrency: "aks:set-concurrency",
  statusChanged: "aks:status-changed",
} as const;

export interface AksStatus {
  storage: "available" | "unavailable";
  /** Where secrets live: the host's Credentials or the extension's safeStorage file. */
  storageSource?: "host" | "safeStorage";
  /** "checking" until activation has installed and run the helper once. */
  helper: "ok" | "failed" | "checking";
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

/** One event of the extension's diagnostics: what it did or what failed, with no secret in it. */
export interface EventEntry {
  /** ISO 8601. */
  time: string;
  level: "info" | "warn";
  message: string;
}
