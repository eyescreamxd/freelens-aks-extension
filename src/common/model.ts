/** Default public client ID (Azure CLI). */
export const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";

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
}
