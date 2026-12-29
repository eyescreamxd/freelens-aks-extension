import { describe, expect, it, vi } from "vitest";
import { ArmClient, ArmError, isAksResourceId, toAksCluster } from "./arm-client";

const RID = "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function setup(responses: Array<Response | Error>, opts: { now?: () => Date } = {}) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers as Record<string, string>,
    });
    const next = queue.shift();
    if (next === undefined) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async (_ms: number) => {});
  const getToken = vi.fn(async (_t: string | undefined) => "SECRET-TOKEN");
  const client = new ArmClient({ fetch: fetch as unknown as typeof globalThis.fetch, getToken, sleep, now: opts.now });
  return { client, calls, sleep, getToken, fetch };
}

describe("ArmClient", () => {
  it("follows nextLink and sends bearer token", async () => {
    const { client, calls, getToken } = setup([
      json(200, {
        value: [{ id: "a", name: "a", location: "x", properties: {} }],
        nextLink: "https://management.azure.com/next?page=2",
      }),
      json(200, { value: [{ id: "b", name: "b", location: "x", properties: {} }] }),
    ]);
    const res = await client.listManagedClusters("t1", "sub1");
    expect(res.map((c) => c.id)).toEqual(["a", "b"]);
    expect(calls[0].url).toContain("api-version=2024-09-01");
    expect(calls[0].url).toContain("/subscriptions/sub1/providers/Microsoft.ContainerService/managedClusters");
    expect(calls[1].url).toBe("https://management.azure.com/next?page=2");
    expect(calls[0].headers.Authorization).toBe("Bearer SECRET-TOKEN");
    expect(calls[1].headers.Authorization).toBe("Bearer SECRET-TOKEN");
    expect(getToken).toHaveBeenCalledWith("t1");
  });

  it("propagates getToken errors unretried", async () => {
    const { client, fetch, sleep, getToken } = setup([]);
    const boom = new Error("needs sign in");
    getToken.mockRejectedValue(boom);
    await expect(client.listTenants()).rejects.toBe(boom);
    expect(fetch).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("throws on repeated nextLink with bounded calls", async () => {
    const link = "https://management.azure.com/next?page=2";
    const { client, fetch } = setup([
      json(200, { value: [], nextLink: link }),
      json(200, { value: [], nextLink: link }),
      json(200, { value: [], nextLink: link }),
    ]);
    await expect(client.listTenants()).rejects.toBeInstanceOf(ArmError);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("refuses nextLink on a foreign host", async () => {
    const { client, fetch } = setup([json(200, { value: [], nextLink: "https://evil.example/x?secret=1" })]);
    const err = (await client.listTenants().catch((e) => e)) as ArmError;
    expect(err).toBeInstanceOf(ArmError);
    expect(err.message).not.toContain("secret");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("lists tenants and subscriptions filtered by tenant", async () => {
    const { client, calls } = setup([
      json(200, { value: [{ tenantId: "t1", displayName: "T" }] }),
      json(200, {
        value: [
          { subscriptionId: "s1", displayName: "S1", tenantId: "t1", state: "Enabled" },
          { subscriptionId: "s2", displayName: "S2", tenantId: "t2", state: "Enabled" },
        ],
      }),
    ]);
    expect(await client.listTenants()).toEqual([{ tenantId: "t1", displayName: "T" }]);
    const subs = await client.listSubscriptions("t1");
    expect(subs.map((s) => s.subscriptionId)).toEqual(["s1"]);
    expect(calls[0].url).toContain("/tenants?api-version=2022-12-01");
    expect(calls[1].url).toContain("/subscriptions?api-version=2022-12-01");
  });

  it("asks for the home-tenant token when listing tenants", async () => {
    const { client, getToken } = setup([json(200, { value: [] })]);
    await client.listTenants();
    expect(getToken).toHaveBeenCalledWith(undefined);
  });

  it("bounds every request with an abort signal", async () => {
    const { client, fetch } = setup([json(200, { value: [] })]);
    await client.listTenants();
    const init = fetch.mock.calls[0][1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("releases the body of a response it retries", async () => {
    const busy = json(503, { error: { code: "Busy" } });
    const cancel = vi.spyOn(busy.body as ReadableStream, "cancel");
    const { client } = setup([busy, json(200, { value: [] })]);
    await client.listTenants();
    expect(cancel).toHaveBeenCalled();
  });

  it("reports a list page that is not JSON without quoting it", async () => {
    const { client } = setup([new Response("<html>proxy login page secret-ish</html>", { status: 200 })]);
    const error = await client.listTenants().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ArmError);
    expect((error as Error).message).toBe("ARM GET /tenants failed: invalid JSON response");
  });

  it("says a request timed out rather than a generic network error", async () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const { client } = setup([timeout, timeout, timeout, timeout]);
    await expect(client.listTenants()).rejects.toThrow("ARM GET /tenants failed: timed out");
  });

  it("retries 429 honoring Retry-After", async () => {
    const { client, sleep } = setup([json(429, {}, { "Retry-After": "2" }), json(200, { value: [] })]);
    await client.listTenants();
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("caps a large Retry-After at 30 seconds", async () => {
    const { client, sleep } = setup([json(429, {}, { "Retry-After": "3600" }), json(200, { value: [] })]);
    await client.listTenants();
    expect(sleep).toHaveBeenCalledWith(30_000);
  });

  it("honours an HTTP-date Retry-After, capped and never negative", async () => {
    const now = new Date("2026-11-17T10:00:00Z");
    const later = new Date(now.getTime() + 5000).toUTCString();
    const far = new Date(now.getTime() + 3_600_000).toUTCString();
    const past = new Date(now.getTime() - 5000).toUTCString();
    const { client, sleep } = setup(
      [
        json(503, {}, { "Retry-After": later }),
        json(503, {}, { "Retry-After": far }),
        json(503, {}, { "Retry-After": past }),
        json(200, { value: [] }),
      ],
      { now: () => now },
    );
    await client.listTenants();
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000, 30_000, 0]);
  });

  it("falls back to backoff for an unparsable Retry-After", async () => {
    const { client, sleep } = setup([json(429, {}, { "Retry-After": "soon" }), json(200, { value: [] })]);
    await client.listTenants();
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it("uses exponential backoff and gives up after 4 attempts on 500", async () => {
    const { client, sleep, fetch } = setup([json(500, {}), json(500, {}), json(500, {}), json(500, {})]);
    await expect(client.listTenants()).rejects.toMatchObject({ status: 500 });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
  });

  it("retries network errors", async () => {
    const { client, fetch } = setup([new Error("boom"), json(200, { value: [] })]);
    await client.listTenants();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry 403 and exposes code without leaking token", async () => {
    const { client, fetch } = setup([
      json(403, { error: { code: "AuthorizationFailed", message: "Bearer SECRET-TOKEN" } }),
    ]);
    const err = (await client.listTenants().catch((e) => e)) as ArmError;
    expect(err).toBeInstanceOf(ArmError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("AuthorizationFailed");
    expect(err.message).toBe("ARM GET /tenants failed: 403 AuthorizationFailed");
    expect(err.message).not.toContain("SECRET-TOKEN");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("posts listClusterUserCredential without server-fqdn, like az aks get-credentials", async () => {
    const { client, calls } = setup([json(200, { kubeconfigs: [{ name: "clusterUser", value: "QUJD" }] })]);
    const v = await client.listUserCredential(
      "t1",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
      false,
    );
    expect(v).toBe("QUJD");
    expect(calls[0].method).toBe("POST");
    expect(new URL(calls[0].url).search).toBe("?api-version=2024-09-01");
  });

  it("asks for the public FQDN of a private cluster with server-fqdn=public, like az --public-fqdn", async () => {
    const { client, calls } = setup([json(200, { kubeconfigs: [{ value: "QURN" }] })]);
    expect(await client.listAdminCredential("t1", RID, true)).toBe("QURN");
    expect(new URL(calls[0].url).pathname).toMatch(/\/listClusterAdminCredential$/);
    expect(new URL(calls[0].url).search).toBe("?api-version=2024-09-01&server-fqdn=public");
  });

  it.each([
    [
      "a host before the path",
      "@evil.example/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
    ],
    [
      "a protocol-relative host",
      "//evil.example/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
    ],
    ["another provider", "/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/c"],
    ["a query", "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c?x=1"],
    ["extra segments", `${RID}/../../x`],
  ])("refuses a credential call for a resource ID with %s, sending no token", async (_name, resourceId) => {
    const { client, fetch, getToken } = setup([json(200, { kubeconfigs: [{ value: "QUJD" }] })]);
    await expect(client.listAdminCredential("t", resourceId, false)).rejects.toThrow("Invalid AKS resource ID");
    expect(fetch).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("encodes the subscription ID in the cluster list URL", async () => {
    const { client, calls } = setup([json(200, { value: [] })]);
    await client.listManagedClusters("t", "s/../x?y");
    expect(new URL(calls[0].url).pathname).toBe(
      "/subscriptions/s%2F..%2Fx%3Fy/providers/Microsoft.ContainerService/managedClusters",
    );
  });

  it("fails when credential response has no kubeconfig", async () => {
    const { client } = setup([json(200, { kubeconfigs: [] })]);
    await expect(client.listUserCredential("t", RID, false)).rejects.toBeInstanceOf(ArmError);
  });
});

describe("isAksResourceId", () => {
  it("accepts a managed cluster ID in any letter case", () => {
    expect(isAksResourceId(RID)).toBe(true);
    expect(
      isAksResourceId(
        "/subscriptions/s/resourceGroups/rg.(dev)_1/providers/Microsoft.ContainerService/managedClusters/c-1",
      ),
    ).toBe(true);
    expect(isAksResourceId(RID.toLowerCase())).toBe(true);
  });

  it("rejects anything else", () => {
    for (const id of [
      "",
      "@h/subscriptions/s",
      `${RID}/x`,
      `${RID}#f`,
      "/subscriptions/s@h/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/..",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/.",
      "/subscriptions/s/resourceGroups/../providers/Microsoft.ContainerService/managedClusters/c",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/%2e%2e",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/%2E%2E",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/a\\..",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/a b",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/a\tb",
    ]) {
      expect(isAksResourceId(id)).toBe(false);
    }
  });
});

describe("toAksCluster", () => {
  const t = { tenantId: "t1", displayName: "Tenant" };
  const s = { subscriptionId: "s1", displayName: "Sub", tenantId: "t1", state: "Enabled" };
  const id = "/subscriptions/s1/RESOURCEGROUPS/My-Rg/providers/Microsoft.ContainerService/managedClusters/c1";

  it("maps properties", () => {
    const c = toAksCluster(
      t,
      s,
      {
        id,
        name: "c1",
        location: "westeurope",
        properties: {
          kubernetesVersion: "1.30.1",
          powerState: { code: "Running" },
          aadProfile: { managed: true, enableAzureRBAC: true },
          disableLocalAccounts: true,
          apiServerAccessProfile: { enablePrivateCluster: true, authorizedIPRanges: ["203.0.113.7/32"] },
          fqdn: "pub.example",
          privateFQDN: "priv.example",
        },
      },
      "key1",
      "acc1",
    );
    expect(c).toEqual({
      key: "key1",
      resourceId: id,
      name: "c1",
      tenantId: "t1",
      tenantName: "Tenant",
      subscriptionId: "s1",
      subscriptionName: "Sub",
      resourceGroup: "My-Rg",
      location: "westeurope",
      kubernetesVersion: "1.30.1",
      powerState: "Running",
      aadManaged: true,
      aadLegacy: false,
      azureRbac: true,
      localAccountsDisabled: true,
      privateCluster: true,
      ipRestricted: true,
      fqdn: "pub.example",
      privateFqdn: "priv.example",
      accountIds: ["acc1"],
    });
  });

  it("keeps only whether IP ranges restrict the API server, never the ranges", () => {
    // ARM spells the field authorizedIPRanges; az CLI prints it as authorizedIpRanges.
    const c = toAksCluster(
      t,
      s,
      {
        id,
        name: "c1",
        location: "x",
        properties: { apiServerAccessProfile: { authorizedIPRanges: ["198.51.100.0/24"] } },
      },
      "k",
      "a",
    );
    expect(c.ipRestricted).toBe(true);
    expect(JSON.stringify(c)).not.toContain("198.51.100");
    const open = toAksCluster(
      t,
      s,
      { id, name: "c1", location: "x", properties: { apiServerAccessProfile: { authorizedIPRanges: [] } } },
      "k",
      "a",
    );
    expect(open.ipRestricted).toBe(false);
  });

  it("handles missing aadProfile and unknown power state", () => {
    const c = toAksCluster(
      t,
      s,
      { id, name: "c1", location: "x", properties: { powerState: { code: "Weird" } } },
      "k",
      "a",
    );
    expect(c.aadManaged).toBe(false);
    expect(c.aadLegacy).toBe(false);
    expect(c.powerState).toBe("Unknown");
    expect(c.localAccountsDisabled).toBe(false);
    expect(c.privateCluster).toBe(false);
    expect(c.ipRestricted).toBe(false);
  });

  it("gives missing display names an empty string and drops an fqdn that is not a host name", () => {
    const c = toAksCluster(
      { tenantId: "t1" },
      { subscriptionId: "s1", tenantId: "t1", state: "Enabled" },
      { id, properties: { fqdn: "not a host", privateFQDN: "priv.example.io" } } as never,
      "k",
      "a",
    );
    expect(c.tenantName).toBe("");
    expect(c.subscriptionName).toBe("");
    expect(c.name).toBe("");
    expect(c.location).toBe("");
    expect(c.fqdn).toBeUndefined();
    expect(c.privateFqdn).toBe("priv.example.io");
  });

  it("marks legacy AAD", () => {
    const c = toAksCluster(t, s, { id, name: "c1", location: "x", properties: { aadProfile: {} } }, "k", "a");
    expect(c.aadLegacy).toBe(true);
    expect(c.aadManaged).toBe(false);
  });
});
