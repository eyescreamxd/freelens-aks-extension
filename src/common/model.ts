/** Default public client ID (Azure CLI). */
export const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";

const GUID_PATTERN = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CLUSTER_KEY_PATTERN = /^[0-9a-f]{64}$/;

/** An Entra application (client) ID is a GUID. */
export function isValidClientId(value: string): boolean {
  return GUID_PATTERN.test(value);
}

/** An Entra tenant ID is a GUID. */
export function isTenantId(value: unknown): value is string {
  return typeof value === "string" && GUID_PATTERN.test(value);
}

/** A cluster key: the lowercase hex SHA-256 of the lowercased resource ID. */
export function isClusterKey(value: unknown): value is string {
  return typeof value === "string" && CLUSTER_KEY_PATTERN.test(value);
}

/** The stored client ID if it is valid, else the default; `invalid` tells the caller to say so. */
export function resolveClientId(stored: string): { clientId: string; invalid: boolean } {
  if (isValidClientId(stored)) return { clientId: stored, invalid: false };
  return { clientId: AZURE_CLI_CLIENT_ID, invalid: true };
}

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 16;

/** A number of parallel credential calls a user may choose: a whole number in 1..16. */
export function isValidConcurrency(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_CONCURRENCY;
}

/** Parallel credential calls of a refresh: a whole number in 1..16; anything that is not a finite number gives 4. */
export function clampConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.trunc(value)));
}

const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** A DNS host name of at least two labels: letters, digits and inner hyphens, 63 per label, 253 in all. */
export function isDnsHostname(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 253) return false;
  const labels = value.split(".");
  return labels.length >= 2 && labels.every((label) => DNS_LABEL.test(label));
}

export type AuthMode = "entra" | "admin";
export type ServerKind = "public" | "private";

export interface AksCluster {
  key: string;
  resourceId: string;
  name: string;
  tenantId: string;
  tenantName: string;
  subscriptionId: string;
  subscriptionName: string;
  resourceGroup: string;
  location: string;
  kubernetesVersion: string;
  powerState: "Running" | "Stopped" | "Unknown";
  aadManaged: boolean;
  aadLegacy: boolean;
  azureRbac: boolean;
  localAccountsDisabled: boolean;
  privateCluster: boolean;
  /**
   * Whether the public API server accepts only some IP addresses (authorized IP ranges). The ranges themselves are not
   * kept. Undefined in a store written before this field.
   */
  ipRestricted?: boolean;
  fqdn?: string;
  privateFqdn?: string;
  /** homeAccountId of accounts that see the cluster, in sign-in order. */
  accountIds: string[];
}

export interface ClusterOverrides {
  mode?: AuthMode;
  server?: ServerKind;
  accountId?: string;
}

export function selectAccount(c: AksCluster, o?: ClusterOverrides): string | undefined {
  if (o?.accountId !== undefined && c.accountIds.includes(o.accountId)) return o.accountId;
  return c.accountIds[0];
}

/** Available modes in preference order: entra, admin. */
export function availableModes(c: AksCluster): AuthMode[] {
  const modes: AuthMode[] = [];
  if (c.aadManaged) modes.push("entra");
  if (!c.localAccountsDisabled) modes.push("admin");
  return modes;
}

export function selectAuthMode(c: AksCluster, o?: ClusterOverrides): AuthMode | undefined {
  const modes = availableModes(c);
  if (o?.mode !== undefined && modes.includes(o.mode)) return o.mode;
  return modes[0];
}

function availableServers(c: AksCluster): ServerKind[] {
  const kinds: ServerKind[] = [];
  if (c.fqdn) kinds.push("public");
  if (c.privateFqdn) kinds.push("private");
  return kinds;
}

export function selectServerKind(c: AksCluster, o?: ClusterOverrides): ServerKind | undefined {
  const kinds = availableServers(c);
  if (o?.server !== undefined && kinds.includes(o.server)) return o.server;
  return kinds[0];
}

/** Whether a credential for `kind` must ask for the public FQDN: only a private cluster's is not its default server. */
export function wantsPublicFqdn(c: Pick<AksCluster, "privateCluster">, kind: ServerKind): boolean {
  return kind === "public" && c.privateCluster;
}

export function authLabel(c: AksCluster, o?: ClusterOverrides): "entra" | "entra-azure-rbac" | "admin" | "unavailable" {
  const mode = selectAuthMode(c, o);
  if (mode === undefined) return "unavailable";
  if (mode === "admin") return "admin";
  return c.azureRbac ? "entra-azure-rbac" : "entra";
}

/** Per-cluster connection info cached from listClusterUserCredential. */
export interface ClusterInfo {
  endpoints: Partial<Record<ServerKind, { server: string; certificateAuthorityData: string }>>;
  error?: string;
  /** The error is a failed fetch (ARM unavailable, an unreadable answer), not a denial: the next refresh tries again. */
  retry?: boolean;
}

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
  /** Signed in just now: a refresh is listing its tenants and clusters. */
  listing?: boolean;
}
