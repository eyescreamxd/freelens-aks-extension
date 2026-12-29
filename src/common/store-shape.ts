import {
  type AksCluster,
  type AuthMode,
  type ClusterInfo,
  type ClusterOverrides,
  isClusterKey,
  isDnsHostname,
  isTenantId,
  type ServerKind,
} from "./model";

/**
 * Checks what the store file holds. The file is user-writable and its content reaches kubeconfig servers, file paths
 * and ARM calls, so every entry is checked and an invalid one dropped; the next refresh fetches it again.
 */

const ENDPOINT_ID = /^[0-9a-f]{16}$/;
const POWER_STATES: readonly AksCluster["powerState"][] = ["Running", "Stopped", "Unknown"];
const SERVER_KINDS: readonly ServerKind[] = ["public", "private"];
const AUTH_MODES: readonly AuthMode[] = ["entra", "admin"];
const MAX_ERROR = 300;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";

export function toEndpointId(value: unknown): string | undefined {
  return isString(value) && ENDPOINT_ID.test(value) ? value : undefined;
}

export function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isString) : [];
}

/** Fields that identify or reach the cluster: an entry without them is dropped. */
const STRICT_STRINGS = ["resourceId", "subscriptionId", "resourceGroup", "kubernetesVersion"];
/** Fields shown in labels only: a missing one becomes an empty string. */
const DISPLAY_STRINGS = ["name", "tenantName", "subscriptionName", "location"] as const;
const BOOLEANS = ["aadManaged", "aadLegacy", "azureRbac", "localAccountsDisabled", "privateCluster"];

function isCluster(key: string, c: unknown): c is Record<string, unknown> {
  if (!isRecord(c) || c.key !== key || !isClusterKey(key) || !isTenantId(c.tenantId)) return false;
  return (
    STRICT_STRINGS.every((f) => isString(c[f])) &&
    BOOLEANS.every((f) => isBoolean(c[f])) &&
    POWER_STATES.includes(c.powerState as AksCluster["powerState"]) &&
    (c.ipRestricted === undefined || isBoolean(c.ipRestricted)) &&
    (c.fqdn === undefined || isDnsHostname(c.fqdn)) &&
    (c.privateFqdn === undefined || isDnsHostname(c.privateFqdn)) &&
    Array.isArray(c.accountIds) &&
    c.accountIds.length > 0 &&
    c.accountIds.every(isString)
  );
}

export function toClusters(value: unknown): Record<string, AksCluster> {
  const out: Record<string, AksCluster> = {};
  if (!isRecord(value)) return out;
  // A key must be 64 hex, so `__proto__` from the file never becomes an assignment target.
  for (const [key, c] of Object.entries(value)) {
    if (!isCluster(key, c)) continue;
    const display = Object.fromEntries(DISPLAY_STRINGS.map((f) => [f, isString(c[f]) ? c[f] : ""]));
    // Discovery stores tenant IDs in lowercase; a hand-edited file may not.
    out[key] = { ...c, ...display, tenantId: (c.tenantId as string).toLowerCase() } as unknown as AksCluster;
  }
  return out;
}

/** An https server whose host is the cluster's fqdn or private fqdn, with a CA. Discovery and load share it. */
export function isClusterEndpoint(
  ep: unknown,
  c: Pick<AksCluster, "fqdn" | "privateFqdn">,
): ep is { server: string; certificateAuthorityData: string } {
  if (!isRecord(ep) || !isString(ep.server) || !isString(ep.certificateAuthorityData)) return false;
  if (ep.certificateAuthorityData === "") return false;
  let url: URL;
  try {
    url = new URL(ep.server);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return false;
  const hosts = [c.fqdn, c.privateFqdn].filter(isString).map((h) => h.toLowerCase());
  return hosts.includes(url.hostname.toLowerCase());
}

/**
 * Keeps the info of stored clusters only, and of each only the endpoints that pass `isEndpoint`. An entry left with
 * no endpoint and no error is dropped, so the next refresh fetches it again instead of reporting no access.
 */
export function toClusterInfo(value: unknown, clusters: Record<string, AksCluster>): Record<string, ClusterInfo> {
  const out: Record<string, ClusterInfo> = {};
  if (!isRecord(value)) return out;
  for (const [key, info] of Object.entries(value)) {
    if (!Object.hasOwn(clusters, key) || !isRecord(info) || !isRecord(info.endpoints)) continue;
    const endpoints: ClusterInfo["endpoints"] = {};
    for (const kind of SERVER_KINDS) {
      const ep = info.endpoints[kind];
      if (isClusterEndpoint(ep, clusters[key])) {
        endpoints[kind] = { server: ep.server, certificateAuthorityData: ep.certificateAuthorityData };
      }
    }
    const error = isString(info.error) && info.error !== "" ? info.error.slice(0, MAX_ERROR) : undefined;
    if (Object.keys(endpoints).length === 0 && error === undefined) continue;
    if (error === undefined) out[key] = { endpoints };
    // A failed fetch stays one: loaded without its flag, it would read as a denial and never be retried.
    else out[key] = info.retry === true ? { endpoints, error, retry: true } : { endpoints, error };
  }
  return out;
}

const isAuthMode = (v: unknown): v is AuthMode => AUTH_MODES.some((mode) => mode === v);
const isServerKind = (v: unknown): v is ServerKind => SERVER_KINDS.some((kind) => kind === v);

/** Keeps only known fields with valid values; undefined when none is left. IPC and load share it. */
export function toOverrides(raw: unknown): ClusterOverrides | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ClusterOverrides = {};
  if (isAuthMode(raw.mode)) out.mode = raw.mode;
  if (isServerKind(raw.server)) out.server = raw.server;
  if (isString(raw.accountId) && raw.accountId !== "") out.accountId = raw.accountId;
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Keeps the overrides of stored clusters only, each with its valid fields; an entry with none left is dropped. */
export function toOverridesMap(value: unknown, clusters: Record<string, AksCluster>): Record<string, ClusterOverrides> {
  const out: Record<string, ClusterOverrides> = {};
  if (!isRecord(value)) return out;
  for (const [key, raw] of Object.entries(value)) {
    if (!Object.hasOwn(clusters, key)) continue;
    const overrides = toOverrides(raw);
    if (overrides !== undefined) out[key] = overrides;
  }
  return out;
}
