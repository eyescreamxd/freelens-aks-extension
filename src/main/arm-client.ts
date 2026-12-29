import { type AksCluster, isDnsHostname } from "../common/model";

export type Fetch = typeof globalThis.fetch;
export type GetArmToken = (tenantId: string | undefined) => Promise<string>;

export interface ArmTenant {
  tenantId: string;
  /** Optional in ARM: a tenant may have none. */
  displayName?: string;
}

export interface ArmSubscription {
  subscriptionId: string;
  displayName?: string;
  tenantId: string;
  state: string;
}

export interface ArmManagedCluster {
  id: string;
  name: string;
  location: string;
  properties: Record<string, unknown>;
}

export class ArmError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ArmError";
    this.status = status;
    this.code = code;
  }
}

const ARM = "https://management.azure.com";
const AKS_API = "2024-09-01";
const BASE_API = "2022-12-01";
const MAX_RETRIES = 3;
const MAX_PAGES = 100;
/** A server-sent Retry-After longer than this is cut down, so one throttled call cannot stall a refresh. */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * One path segment: no separator, query, fragment, userinfo, percent-escape, backslash, whitespace or control
 * character, and not `.` or `..`, so WHATWG URL parsing cannot move the request out of the ID's path.
 */
const SEGMENT = String.raw`(?!\.{1,2}(?:/|$))[^/?#@%\\\s\x00-\x1f\x7f]+`;
const AKS_RESOURCE_ID = new RegExp(
  String.raw`^/subscriptions/${SEGMENT}/resourceGroups/${SEGMENT}/providers/Microsoft\.ContainerService/managedClusters/${SEGMENT}$`,
  "i",
);

/**
 * True for the ID of an AKS managed cluster. ARM content and the user-writable store are data, and the ID is joined
 * onto the ARM origin, so anything else (a leading `@host`, `//host`, a query or extra segments) is refused.
 */
export function isAksResourceId(id: string): boolean {
  return AKS_RESOURCE_ID.test(id);
}

interface Page<T> {
  value?: T[];
  nextLink?: string;
}

export class ArmClient {
  private readonly fetch: Fetch;
  private readonly getToken: GetArmToken;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(deps: {
    fetch: Fetch;
    getToken: GetArmToken;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    now?: () => Date;
  }) {
    this.fetch = deps.fetch;
    this.getToken = deps.getToken;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = deps.timeoutMs ?? 30000;
    this.now = deps.now ?? (() => new Date());
  }

  listTenants(): Promise<ArmTenant[]> {
    return this.listAll<ArmTenant>(undefined, `${ARM}/tenants?api-version=${BASE_API}`);
  }

  async listSubscriptions(tenantId: string): Promise<ArmSubscription[]> {
    const all = await this.listAll<ArmSubscription>(tenantId, `${ARM}/subscriptions?api-version=${BASE_API}`);
    return all.filter((s) => s.tenantId?.toLowerCase() === tenantId.toLowerCase());
  }

  listManagedClusters(tenantId: string, subscriptionId: string): Promise<ArmManagedCluster[]> {
    return this.listAll<ArmManagedCluster>(
      tenantId,
      `${ARM}/subscriptions/${encodeURIComponent(subscriptionId)}/providers/Microsoft.ContainerService/managedClusters?api-version=${AKS_API}`,
    );
  }

  /**
   * `publicFqdn`: the public FQDN of a private cluster (`server-fqdn=public`, as `az aks get-credentials --public-fqdn`).
   * Otherwise no `server-fqdn`, as az sends none: the server is then the cluster's default, the public FQDN of a public
   * cluster and the private FQDN of a private one.
   */
  listUserCredential(tenantId: string, resourceId: string, publicFqdn: boolean): Promise<string> {
    return this.credential(tenantId, resourceId, "listClusterUserCredential", publicFqdn);
  }

  /** `publicFqdn` as for {@link listUserCredential}. */
  listAdminCredential(tenantId: string, resourceId: string, publicFqdn: boolean): Promise<string> {
    return this.credential(tenantId, resourceId, "listClusterAdminCredential", publicFqdn);
  }

  private async credential(tenantId: string, resourceId: string, op: string, publicFqdn: boolean): Promise<string> {
    // The bearer token must reach ARM only: refuse an ID that would move the request to another host.
    if (!isAksResourceId(resourceId)) throw new ArmError(`ARM POST ${op} failed: Invalid AKS resource ID`, 0);
    const url = `${ARM}${resourceId}/${op}?api-version=${AKS_API}${publicFqdn ? "&server-fqdn=public" : ""}`;
    if (!isArmUrl(url)) throw new ArmError(`ARM POST ${op} failed: Invalid AKS resource ID`, 0);
    const res = await this.request(tenantId, "POST", url);
    const body = (await res.json().catch(() => undefined)) as { kubeconfigs?: Array<{ value?: string }> } | undefined;
    const value = body?.kubeconfigs?.[0]?.value;
    if (typeof value !== "string" || value === "") {
      throw new ArmError(`ARM POST ${pathOf(url)} failed: ${res.status} no kubeconfig in response`, res.status);
    }
    return value;
  }

  private async listAll<T>(tenantId: string | undefined, firstUrl: string): Promise<T[]> {
    const out: T[] = [];
    const visited = new Set<string>();
    let url: string | undefined = firstUrl;
    while (url) {
      if (visited.has(url) || visited.size >= MAX_PAGES) {
        throw new ArmError(`ARM GET ${pathOf(firstUrl)} failed: paging loop or too many pages`, 0);
      }
      visited.add(url);
      const res = await this.request(tenantId, "GET", url);
      let page: Page<T>;
      try {
        page = (await res.json()) as Page<T>;
      } catch {
        // The parse error quotes the body, which may be a proxy page: report the failure, not the content.
        throw new ArmError(`ARM GET ${pathOf(url)} failed: invalid JSON response`, res.status);
      }
      out.push(...(page.value ?? []));
      url = page.nextLink;
      if (url && !isArmUrl(url)) {
        throw new ArmError(`ARM GET ${pathOf(firstUrl)} failed: nextLink points outside ${ARM}`, 0);
      }
    }
    return out;
  }

  private async request(tenantId: string | undefined, method: string, url: string): Promise<Response> {
    const path = pathOf(url);
    for (let attempt = 0; ; attempt++) {
      // Token errors (sign-in required, MSAL failures) propagate unretried and unchanged.
      const token = await this.getToken(tenantId);
      let res: Response | undefined;
      let netErr: unknown;
      try {
        res = await this.fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        netErr = e;
      }
      if (res?.ok) return res;
      const retryable = netErr !== undefined || res!.status === 429 || res!.status >= 500;
      if (!retryable || attempt >= MAX_RETRIES) {
        if (netErr !== undefined) {
          const what = (netErr as { name?: unknown } | null)?.name === "TimeoutError" ? "timed out" : "network error";
          throw new ArmError(`ARM ${method} ${path} failed: ${what}`, 0, undefined, netErr);
        }
        const code = await errorCode(res!);
        throw new ArmError(`ARM ${method} ${path} failed: ${res!.status}${code ? ` ${code}` : ""}`, res!.status, code);
      }
      const wait = delayMs(res, attempt, this.now());
      // An unread body keeps its connection busy until garbage collection.
      await res?.body?.cancel().catch(() => undefined);
      await this.sleep(wait);
    }
  }
}

function isArmUrl(url: string): boolean {
  try {
    return new URL(url).origin === ARM;
  } catch {
    return false;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split("?")[0];
  }
}

/** Retry-After in seconds or as an HTTP date, capped at 30 s; otherwise exponential backoff. */
function delayMs(res: Response | undefined, attempt: number, now: Date): number {
  const ra = res?.headers.get("Retry-After")?.trim();
  if (ra !== undefined && ra !== "") {
    let ms: number | undefined;
    if (/^\d+(\.\d+)?$/.test(ra)) ms = Number(ra) * 1000;
    else {
      const at = Date.parse(ra);
      if (Number.isFinite(at)) ms = Math.max(0, at - now.getTime());
    }
    if (ms !== undefined && Number.isFinite(ms)) return Math.min(ms, MAX_RETRY_AFTER_MS);
  }
  return 1000 * 2 ** attempt;
}

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

const hasEntries = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

export function toAksCluster(
  t: ArmTenant,
  s: ArmSubscription,
  m: ArmManagedCluster,
  key: string,
  accountId: string,
): AksCluster {
  const p = m.properties ?? {};
  const aad = asRecord(p.aadProfile);
  const code = asRecord(p.powerState)?.code;
  const rg = /\/resourceGroups\/([^/]+)\//i.exec(m.id)?.[1] ?? "";
  return {
    key,
    resourceId: m.id,
    // Display names are data for labels only: a missing one is empty, never a dropped cluster.
    name: str(m.name) ?? "",
    tenantId: t.tenantId,
    tenantName: str(t.displayName) ?? "",
    subscriptionId: s.subscriptionId,
    subscriptionName: str(s.displayName) ?? "",
    resourceGroup: rg,
    location: str(m.location) ?? "",
    kubernetesVersion: str(p.kubernetesVersion) ?? "",
    powerState: code === "Running" || code === "Stopped" ? code : "Unknown",
    aadManaged: aad?.managed === true,
    aadLegacy: aad !== undefined && aad.managed !== true,
    azureRbac: aad?.enableAzureRBAC === true,
    localAccountsDisabled: p.disableLocalAccounts === true,
    privateCluster: asRecord(p.apiServerAccessProfile)?.enablePrivateCluster === true,
    // Only whether ranges are set: which addresses they allow is the owner's network detail, not shown anywhere.
    // ARM spells it authorizedIPRanges (az CLI prints authorizedIpRanges, which ARM does not send).
    ipRestricted: hasEntries(asRecord(p.apiServerAccessProfile)?.authorizedIPRanges),
    // Servers are built from these: anything but a DNS host name is dropped here, as on load.
    fqdn: isDnsHostname(p.fqdn) ? p.fqdn : undefined,
    privateFqdn: isDnsHostname(p.privateFQDN) ? p.privateFQDN : undefined,
    accountIds: [accountId],
  };
}
