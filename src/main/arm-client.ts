import type { AksCluster, ServerKind } from "../common/model";

export type Fetch = typeof globalThis.fetch;
export type GetArmToken = (tenantId: string | undefined) => Promise<string>;

export interface ArmTenant {
  tenantId: string;
  displayName: string;
}

export interface ArmSubscription {
  subscriptionId: string;
  displayName: string;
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

interface Page<T> {
  value?: T[];
  nextLink?: string;
}

export class ArmClient {
  private readonly fetch: Fetch;
  private readonly getToken: GetArmToken;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(deps: {
    fetch: Fetch;
    getToken: GetArmToken;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
  }) {
    this.fetch = deps.fetch;
    this.getToken = deps.getToken;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = deps.timeoutMs ?? 30000;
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
      `${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.ContainerService/managedClusters?api-version=${AKS_API}`,
    );
  }

  listUserCredential(tenantId: string, resourceId: string, server: ServerKind): Promise<string> {
    return this.credential(tenantId, resourceId, "listClusterUserCredential", server);
  }

  listAdminCredential(tenantId: string, resourceId: string, server: ServerKind): Promise<string> {
    return this.credential(tenantId, resourceId, "listClusterAdminCredential", server);
  }

  private async credential(tenantId: string, resourceId: string, op: string, server: ServerKind): Promise<string> {
    const url = `${ARM}${resourceId}/${op}?api-version=${AKS_API}&server-fqdn=${server}`;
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
      const page = (await res.json()) as Page<T>;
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
          throw new ArmError(`ARM ${method} ${path} failed: network error`, 0, undefined, netErr);
        }
        const code = await errorCode(res!);
        throw new ArmError(`ARM ${method} ${path} failed: ${res!.status}${code ? ` ${code}` : ""}`, res!.status, code);
      }
      await this.sleep(delayMs(res, attempt));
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

function delayMs(res: Response | undefined, attempt: number): number {
  const ra = res?.headers.get("Retry-After");
  if (ra !== null && ra !== undefined) {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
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
    name: m.name,
    tenantId: t.tenantId,
    tenantName: t.displayName,
    subscriptionId: s.subscriptionId,
    subscriptionName: s.displayName,
    resourceGroup: rg,
    location: m.location,
    kubernetesVersion: str(p.kubernetesVersion) ?? "",
    powerState: code === "Running" || code === "Stopped" ? code : "Unknown",
    aadManaged: aad?.managed === true,
    aadLegacy: aad !== undefined && aad.managed !== true,
    azureRbac: aad?.enableAzureRBAC === true,
    localAccountsDisabled: p.disableLocalAccounts === true,
    privateCluster: asRecord(p.apiServerAccessProfile)?.enablePrivateCluster === true,
    fqdn: str(p.fqdn),
    privateFqdn: str(p.privateFQDN),
    accountIds: [accountId],
  };
}
