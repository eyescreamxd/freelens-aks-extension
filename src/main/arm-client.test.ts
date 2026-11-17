import { describe, expect, it, vi } from "vitest";
import { ArmClient, ArmError, toAksCluster } from "./arm-client";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function setup(responses: Array<Response | Error>) {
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
  const client = new ArmClient({ fetch: fetch as unknown as typeof globalThis.fetch, getToken, sleep });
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

  it("retries 429 honoring Retry-After", async () => {
    const { client, sleep } = setup([json(429, {}, { "Retry-After": "2" }), json(200, { value: [] })]);
    await client.listTenants();
    expect(sleep).toHaveBeenCalledWith(2000);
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

  it("posts listClusterUserCredential with server-fqdn", async () => {
    const { client, calls } = setup([json(200, { kubeconfigs: [{ name: "clusterUser", value: "QUJD" }] })]);
    const v = await client.listUserCredential(
      "t1",
      "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
      "public",
    );
    expect(v).toBe("QUJD");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toContain("/listClusterUserCredential?api-version=2024-09-01&server-fqdn=public");
  });

  it("posts listClusterAdminCredential", async () => {
    const { client, calls } = setup([json(200, { kubeconfigs: [{ value: "QURN" }] })]);
    expect(await client.listAdminCredential("t1", "/subscriptions/s/x/c", "private")).toBe("QURN");
    expect(calls[0].url).toContain("/listClusterAdminCredential?api-version=2024-09-01&server-fqdn=private");
  });

  it("fails when credential response has no kubeconfig", async () => {
    const { client } = setup([json(200, { kubeconfigs: [] })]);
    await expect(client.listUserCredential("t", "/subscriptions/s/x/c", "public")).rejects.toBeInstanceOf(ArmError);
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
          apiServerAccessProfile: { enablePrivateCluster: true },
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
      fqdn: "pub.example",
      privateFqdn: "priv.example",
      accountIds: ["acc1"],
    });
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
  });

  it("marks legacy AAD", () => {
    const c = toAksCluster(t, s, { id, name: "c1", location: "x", properties: { aadProfile: {} } }, "k", "a");
    expect(c.aadLegacy).toBe(true);
    expect(c.aadManaged).toBe(false);
  });
});
