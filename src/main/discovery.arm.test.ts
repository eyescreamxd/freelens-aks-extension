import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { toClusterInfo, toClusters } from "../common/store-shape";
import { ArmClient } from "./arm-client";
import { DiscoveryService } from "./discovery";

import type { AksCluster, ClusterInfo } from "../common/model";

/**
 * The real ARM client under discovery, with ARM answering like it does for a cluster without Entra integration, and the
 * stored result loaded back as at the next start.
 */

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const SUB = "0b1f6471-1bf0-4dda-aec3-111122223333";
const FQDN = "myaks-dns-1a2b3c4d.hcp.westeurope.azmk8s.io";
// ARM spells the resource group segment in lowercase in many responses.
const ID = `/subscriptions/${SUB}/resourcegroups/rg-aks/providers/Microsoft.ContainerService/managedClusters/myaks`;
const CA = Buffer.from("-----BEGIN CERTIFICATE-----\nMIIE...\n-----END CERTIFICATE-----\n").toString("base64");

function kubeconfig(server: string): string {
  return Buffer.from(
    stringify({
      apiVersion: "v1",
      clusters: [{ cluster: { "certificate-authority-data": CA, server }, name: "myaks" }],
      contexts: [{ context: { cluster: "myaks", user: "clusterUser_rg-aks_myaks" }, name: "myaks" }],
      "current-context": "myaks",
      kind: "Config",
      preferences: {},
      users: [
        {
          name: "clusterUser_rg-aks_myaks",
          user: {
            "client-certificate-data": Buffer.from("CERT").toString("base64"),
            "client-key-data": Buffer.from("KEY").toString("base64"),
            token: "0123456789abcdef",
          },
        },
      ],
    }),
    "utf8",
  ).toString("base64");
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

interface Seen {
  method: string;
  url: URL;
}

type Answer = (req: Seen) => Response | undefined;

function fakeArm(credential: Answer) {
  const seen: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = { method: init?.method ?? "GET", url: new URL(String(input)) };
    seen.push(req);
    const path = req.url.pathname;
    if (path === "/tenants") {
      return json({ value: [{ id: `/tenants/${TENANT}`, tenantId: TENANT, displayName: "Contoso" }] });
    }
    if (path === "/subscriptions") {
      return json({
        value: [
          { id: `/subscriptions/${SUB}`, subscriptionId: SUB, tenantId: TENANT, displayName: "Prod", state: "Enabled" },
        ],
      });
    }
    if (path === `/subscriptions/${SUB}/providers/Microsoft.ContainerService/managedClusters`) {
      return json({
        value: [
          {
            id: ID,
            name: "myaks",
            location: "westeurope",
            type: "Microsoft.ContainerService/ManagedClusters",
            properties: {
              provisioningState: "Succeeded",
              powerState: { code: "Running" },
              kubernetesVersion: "1.30.6",
              dnsPrefix: "myaks-dns",
              fqdn: FQDN,
              azurePortalFQDN: "myaks-dns-1a2b3c4d.portal.hcp.westeurope.azmk8s.io",
              enableRBAC: true,
              disableLocalAccounts: false,
            },
          },
        ],
      });
    }
    const answer = credential(req);
    if (answer !== undefined) return answer;
    return json({ error: { code: "NotFound", message: "not found" } }, 404);
  };
  const arm = new ArmClient({ fetch, getToken: async () => "token", sleep: async () => undefined });
  return { arm, seen };
}

async function refreshAndReload(arm: ArmClient) {
  const info: Record<string, ClusterInfo> = {};
  const svc = new DiscoveryService({
    accounts: async () => [{ accountId: "a", username: "u", homeTenantId: TENANT }],
    armFor: () => arm,
    clusterKey: () => "a".repeat(64),
    concurrency: 4,
    getInfo: (k) => info[k],
    setInfo: (k, v) => {
      info[k] = v;
    },
    getOverrides: () => undefined,
  });
  const result = await svc.refresh();
  const stored = JSON.parse(
    JSON.stringify({ clusters: Object.fromEntries(result.clusters.map((c) => [c.key, c])), clusterInfo: info }),
  ) as { clusters: Record<string, AksCluster>; clusterInfo: unknown };
  const clusters = toClusters(stored.clusters);
  return { result, info, clusters, reloaded: toClusterInfo(stored.clusterInfo, clusters) };
}

describe("discovery over the real ARM client, cluster without Entra integration", () => {
  it("stores the endpoint from listClusterUserCredential, and it survives a reload", async () => {
    const { arm, seen } = fakeArm((req) =>
      req.method === "POST" && req.url.pathname === `${ID}/listClusterUserCredential`
        ? json({ kubeconfigs: [{ name: "clusterUser", value: kubeconfig(`https://${FQDN}:443`) }] })
        : undefined,
    );
    const { result, info, reloaded } = await refreshAndReload(arm);
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0]).toMatchObject({ aadManaged: false, fqdn: FQDN, localAccountsDisabled: false });
    const key = result.clusters[0].key;
    expect(info[key]).toEqual({
      endpoints: { public: { server: `https://${FQDN}:443`, certificateAuthorityData: CA } },
    });
    expect(reloaded[key]).toEqual(info[key]);
    const posts = seen.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(1);
    // As az aks get-credentials asks: no server-fqdn for a public cluster.
    expect(posts[0].url.search).toBe("?api-version=2024-09-01");
  });

  it("records a refused credential call on the cluster, keeps it across a reload, and retries it", async () => {
    let refuse = true;
    const { arm } = fakeArm((req) => {
      if (req.method !== "POST" || req.url.pathname !== `${ID}/listClusterUserCredential`) return undefined;
      if (refuse) return json({ error: { code: "BadRequest", message: "rejected" } }, 400);
      return json({ kubeconfigs: [{ name: "clusterUser", value: kubeconfig(`https://${FQDN}:443`) }] });
    });
    const first = await refreshAndReload(arm);
    const key = first.result.clusters[0].key;
    const failed = {
      endpoints: {},
      error: `ARM POST ${ID}/listClusterUserCredential failed: 400 BadRequest`,
      retry: true,
    };
    expect(first.info[key]).toEqual(failed);
    expect(first.reloaded[key]).toEqual(failed);
    refuse = false;
    const info: Record<string, ClusterInfo> = { [key]: first.reloaded[key] };
    const svc = new DiscoveryService({
      accounts: async () => [{ accountId: "a", username: "u", homeTenantId: TENANT }],
      armFor: () => arm,
      clusterKey: () => key,
      concurrency: 4,
      getInfo: (k) => info[k],
      setInfo: (k, v) => {
        info[k] = v;
      },
      getOverrides: () => undefined,
    });
    await svc.refresh();
    expect(info[key]).toEqual({
      endpoints: { public: { server: `https://${FQDN}:443`, certificateAuthorityData: CA } },
    });
  });
});
