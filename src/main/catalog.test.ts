import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock } from "vitest";
import { parse } from "yaml";
import { AksCatalog } from "./catalog";
import { type ExecTarget, KubeconfigWriter } from "./kubeconfig";

import type { AksCluster, ClusterInfo, ClusterOverrides } from "../common/model";

const T1 = "11111111-1111-1111-1111-111111111111";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aks-catalog-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function cluster(name: string, extra: Partial<AksCluster> = {}): AksCluster {
  return {
    key: createHash("sha256").update(name).digest("hex"),
    resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/${name}`,
    name,
    tenantId: T1,
    tenantName: "Tenant One",
    subscriptionId: "s",
    subscriptionName: "Sub One",
    resourceGroup: "rg",
    location: "westeurope",
    kubernetesVersion: "1.30.0",
    powerState: "Running",
    aadManaged: true,
    aadLegacy: false,
    azureRbac: false,
    localAccountsDisabled: false,
    privateCluster: false,
    fqdn: `${name}.hcp.example.io`,
    accountIds: ["a"],
    ...extra,
  };
}

const CA = Buffer.from("CA-BYTES").toString("base64");

function setup(
  opts: {
    info?: Record<string, ClusterInfo>;
    overrides?: Record<string, ClusterOverrides>;
    connected?: Set<string>;
    exec?: () => Promise<ExecTarget>;
  } = {},
) {
  const writer = new KubeconfigWriter(dir);
  const connected = opts.connected ?? new Set<string>();
  const catalog = new AksCatalog({
    writer,
    exec: opts.exec ?? (async () => ({ execPath: "/node", helperPath: "/helper.mjs", endpoint: "ep", nonce: "n" })),
    usernameOf: (id) => `${id}@example.com`,
    getInfo: (k) => opts.info?.[k],
    getOverrides: (k) => opts.overrides?.[k],
    isConnected: (k) => connected.has(k),
  });
  return { catalog, writer, connected };
}

const readCfg = async (path: string) =>
  parse(await readFile(path, "utf8")) as { clusters: Array<{ cluster: Record<string, string> }> };
const ep = (server: string) => ({ server, certificateAuthorityData: CA });

describe("AksCatalog", () => {
  it("creates entities and exec kubeconfigs", async () => {
    const a = cluster("a");
    const b = cluster("b", { privateCluster: true, azureRbac: true });
    const { catalog, writer } = setup({
      info: {
        [a.key]: { endpoints: { public: ep("https://a:443") } },
        [b.key]: { endpoints: { public: ep("https://b:443") } },
      },
    });
    await catalog.apply([a, b]);
    expect(catalog.entities).toHaveLength(2);
    const e = catalog.entities[0];
    expect(e.metadata.uid).toBe(a.key);
    expect(e.metadata.source).toBe("azure-aks");
    expect(e.metadata.name).toBe("a");
    expect(e.metadata.labels).toEqual({
      "azure-account": "a@example.com",
      "azure-tenant": "Tenant One",
      "azure-subscription": "Sub One",
      "azure-resource-group": "rg",
      "azure-region": "westeurope",
      "aks-auth": "entra",
      "aks-private": "false",
      "aks-ip-restricted": "false",
      "aks-power-state": "Running",
    });
    expect(catalog.entities[1].metadata.labels["aks-auth"]).toBe("entra-azure-rbac");
    expect(catalog.entities[1].metadata.labels["aks-private"]).toBe("true");
    expect(e.spec.kubeconfigPath).toBe(writer.pathFor(T1, a.key));
    expect(e.spec.kubeconfigContext).toBe(a.key);
    expect((await readCfg(writer.pathFor(T1, a.key))).clusters[0].cluster.server).toBe("https://a:443");
    expect((await stat(writer.pathFor(T1, b.key))).isFile()).toBe(true);
  });

  it("leaves files and connections alone on an identical apply", async () => {
    const a = cluster("a");
    const { catalog, writer, connected } = setup({ info: { [a.key]: { endpoints: { public: ep("https://a:443") } } } });
    connected.add(a.key);
    await catalog.apply([a]);
    const before = (await stat(writer.pathFor(T1, a.key))).mtimeMs;
    const entity = catalog.entities[0];
    await new Promise((r) => setTimeout(r, 15));
    await catalog.apply([a]);
    expect((await stat(writer.pathFor(T1, a.key))).mtimeMs).toBe(before);
    expect(catalog.entities[0]).toBe(entity);
    expect(entity.disconnect).not.toHaveBeenCalled();
  });

  it("disconnects a connected removed cluster before deleting entity and file", async () => {
    const a = cluster("a");
    const b = cluster("b");
    const { catalog, writer, connected } = setup();
    await catalog.apply([a, b]);
    connected.add(b.key);
    const bEntity = catalog.entities[1];
    const order: string[] = [];
    (bEntity.disconnect as unknown as Mock).mockImplementation(async () => {
      order.push(
        `disconnect:${catalog.entities.length}:${await stat(writer.pathFor(T1, b.key)).then(
          () => "file",
          () => "nofile",
        )}`,
      );
    });
    await catalog.apply([a]);
    expect(order).toEqual(["disconnect:2:file"]);
    expect(catalog.entities.map((e) => e.metadata.uid)).toEqual([a.key]);
    await expect(stat(writer.pathFor(T1, b.key))).rejects.toThrow();
  });

  it("does not disconnect a removed cluster that is not connected", async () => {
    const a = cluster("a");
    const { catalog } = setup();
    await catalog.apply([a]);
    const entity = catalog.entities[0];
    await catalog.apply([]);
    expect(entity.disconnect).not.toHaveBeenCalled();
    expect(catalog.entities).toHaveLength(0);
  });

  it("points a cluster with no stored CA at an unresolvable server, never at its ARM fqdn", async () => {
    const a = cluster("a");
    const { catalog, writer } = setup({ info: { [a.key]: { endpoints: {}, error: "no access to cluster config" } } });
    await catalog.apply([a]);
    const cfg = await readCfg(writer.pathFor(T1, a.key));
    expect(catalog.entities[0].metadata.labels["aks-auth"]).toBe("unavailable");
    expect(cfg.clusters[0].cluster.server).toBe("https://cluster-unavailable.invalid:443");
    expect(cfg.clusters[0].cluster["certificate-authority-data"]).toBeUndefined();
  });

  it("does not write a stored endpoint whose CA is empty", async () => {
    const a = cluster("a");
    const { catalog, writer } = setup({
      info: { [a.key]: { endpoints: { public: { server: "https://a:443", certificateAuthorityData: "" } } } },
    });
    await catalog.apply([a]);
    const cfg = await readCfg(writer.pathFor(T1, a.key));
    expect(cfg.clusters[0].cluster.server).toBe("https://cluster-unavailable.invalid:443");
  });

  it.each([
    "evil.example/x",
    "user@evil.example",
    "evil.example:8443",
    "-bad.example.io",
    "a..example.io",
    `${"x".repeat(64)}.example.io`,
    "localhost",
  ])("does not derive a server from the invalid ARM fqdn %s", async (privateFqdn) => {
    const a = cluster("a", { privateFqdn });
    const { catalog, writer } = setup({
      info: { [a.key]: { endpoints: { public: ep("https://a:443") } } },
      overrides: { [a.key]: { server: "private" } },
    });
    await catalog.apply([a]);
    const cfg = await readCfg(writer.pathFor(T1, a.key));
    expect(cfg.clusters[0].cluster.server).toBe("https://cluster-unavailable.invalid:443");
    expect(cfg.clusters[0].cluster["certificate-authority-data"]).toBeUndefined();
  });

  it("labels a cluster with no usable mode as unavailable and keeps its own endpoint", async () => {
    const a = cluster("a", { aadManaged: false, localAccountsDisabled: true });
    const { catalog, writer } = setup({ info: { [a.key]: { endpoints: { public: ep("https://a:443") } } } });
    await catalog.apply([a]);
    expect(catalog.entities[0].metadata.labels["aks-auth"]).toBe("unavailable");
    expect((await readCfg(writer.pathFor(T1, a.key))).clusters[0].cluster.server).toBe("https://a:443");
  });

  it("derives the private server from ARM with the stored CA, without ARM calls", async () => {
    const a = cluster("a", { privateFqdn: "a.privatelink.example.io" });
    const { catalog, writer } = setup({
      info: { [a.key]: { endpoints: { public: ep("https://a:443") } } },
      overrides: { [a.key]: { server: "private" } },
    });
    await catalog.apply([a]);
    const cluster0 = (await readCfg(writer.pathFor(T1, a.key))).clusters[0].cluster;
    expect(cluster0.server).toBe("https://a.privatelink.example.io:443");
    expect(cluster0["certificate-authority-data"]).toBe(CA);
  });

  it("keeps a cluster with neither fqdn nor endpoint, unavailable and pointed at no server", async () => {
    const a = cluster("a", { fqdn: undefined });
    const { catalog, writer } = setup();
    await catalog.apply([a]);
    expect(catalog.entities.map((e) => e.getId())).toEqual([a.key]);
    expect(catalog.entities[0].metadata.labels["aks-auth"]).toBe("unavailable");
    const cfg = await readCfg(writer.pathFor(T1, a.key));
    expect(cfg.clusters[0].cluster.server).toBe("https://cluster-unavailable.invalid:443");
    expect(cfg.clusters[0].cluster["certificate-authority-data"]).toBeUndefined();
  });

  it("serializes overlapping applies so the later call wins", async () => {
    const a = cluster("a");
    const b = cluster("b");
    const { catalog, writer } = setup();
    await Promise.all([catalog.apply([a, b]), catalog.apply([a])]);
    expect(catalog.entities.map((e) => e.metadata.uid)).toEqual([a.key]);
    expect((await writer.listKeys()).map((k) => k.clusterKey)).toEqual([a.key]);
  });

  it("does not let a rejected apply block the next one", async () => {
    const a = cluster("a");
    let fail = true;
    const writer = new KubeconfigWriter(dir);
    const catalog = new AksCatalog({
      writer,
      exec: async () => {
        if (fail) throw new Error("boom");
        return { execPath: "/node", helperPath: "/h.js", endpoint: "ep", nonce: "n" };
      },
      usernameOf: (id) => id,
      getInfo: () => undefined,
      getOverrides: () => undefined,
      isConnected: () => false,
    });
    await expect(catalog.apply([a])).rejects.toThrow("boom");
    fail = false;
    await catalog.apply([a]);
    expect(catalog.entities).toHaveLength(1);
  });

  it("removes vanished clusters even when the credential endpoint is down", async () => {
    const a = cluster("a");
    const b = cluster("b");
    let down = false;
    const { catalog, writer } = setup({
      exec: async () => {
        if (down) throw new Error("Credential endpoint is not running");
        return { execPath: "/node", helperPath: "/helper.mjs", endpoint: "ep", nonce: "n" };
      },
    });
    await catalog.apply([a, b]);
    down = true;
    await expect(catalog.apply([a])).rejects.toThrow("Credential endpoint is not running");
    expect(catalog.entities.map((e) => e.getId())).toEqual([a.key]);
    expect(await writer.listKeys()).toEqual([{ tenantId: T1, clusterKey: a.key }]);
    // Nothing to write: the endpoint is not needed at all.
    await expect(catalog.apply([])).resolves.toBeUndefined();
    expect(catalog.entities).toHaveLength(0);
  });

  it("clear() removes all entities and files", async () => {
    const a = cluster("a");
    const b = cluster("b");
    const { catalog, writer, connected } = setup();
    connected.add(a.key);
    await catalog.apply([a, b]);
    const aEntity = catalog.entities[0];
    const root = dirname(dirname(writer.pathFor(a.tenantId, a.key)));
    await catalog.clear();
    expect(aEntity.disconnect).toHaveBeenCalledTimes(1);
    expect(catalog.entities).toHaveLength(0);
    expect(await writer.listKeys()).toEqual([]);
    // No empty tenant folder is left to name the tenants the user had.
    expect(await readdir(root)).toEqual([]);
  });

  it("handles an account signing out: drops its only cluster and relabels a shared one", async () => {
    const x = cluster("x", { accountIds: ["a"] });
    const y = cluster("y", { accountIds: ["a", "b"] });
    const { catalog, writer, connected } = setup();
    await catalog.apply([x, y]);
    connected.add(x.key);
    const xEntity = catalog.entities[0];
    const yEntity = catalog.entities[1];
    expect(yEntity.metadata.labels["azure-account"]).toBe("a@example.com");
    const yPath = writer.pathFor(T1, y.key);
    const before = (await stat(yPath)).mtimeMs;
    await new Promise((r) => setTimeout(r, 15));
    await catalog.apply([{ ...y, accountIds: ["b"] }]);
    expect(xEntity.disconnect).toHaveBeenCalledTimes(1);
    await expect(stat(writer.pathFor(T1, x.key))).rejects.toThrow();
    expect(catalog.entities).toEqual([yEntity]);
    expect(yEntity.disconnect).not.toHaveBeenCalled();
    expect(yEntity.metadata.labels["azure-account"]).toBe("b@example.com");
    expect((await stat(yPath)).mtimeMs).toBe(before);
  });

  it("uses the override account for the azure-account label when it sees the cluster", async () => {
    const a = cluster("a", { accountIds: ["a", "b"] });
    const { catalog } = setup({ overrides: { [a.key]: { accountId: "b" } } });
    await catalog.apply([a]);
    expect(catalog.entities[0].metadata.labels["azure-account"]).toBe("b@example.com");
  });

  it("clear() removes entities and files without needing exec()", async () => {
    let failExec = false;
    const exec = async (): Promise<ExecTarget> => {
      if (failExec) throw new Error("nonce unavailable");
      return { execPath: "/node", helperPath: "/helper.mjs", endpoint: "ep", nonce: "n" };
    };
    const a = cluster("a");
    const { catalog, writer } = setup({ exec });
    await catalog.apply([a]);
    failExec = true;
    await catalog.clear();
    expect(catalog.entities).toHaveLength(0);
    await expect(stat(writer.pathFor(T1, a.key))).rejects.toThrow();
  });

  it("clear() still removes a connected cluster whose disconnect fails", async () => {
    const a = cluster("a");
    const b = cluster("b");
    const connected = new Set<string>();
    const { catalog, writer } = setup({ connected });
    await catalog.apply([a, b]);
    connected.add(a.key);
    (catalog.entities[0].disconnect as Mock).mockRejectedValueOnce(new Error("busy"));
    await catalog.clear();
    expect(catalog.entities).toHaveLength(0);
    await expect(stat(writer.pathFor(T1, a.key))).rejects.toThrow();
    await expect(stat(writer.pathFor(T1, b.key))).rejects.toThrow();
  });

  it("drain() waits for queued applies, a failing one included", async () => {
    let calls = 0;
    const exec = async (): Promise<ExecTarget> => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      if (calls === 1) throw new Error("first fails");
      return { execPath: "/node", helperPath: "/helper.mjs", endpoint: "ep", nonce: "n" };
    };
    const a = cluster("a");
    const { catalog } = setup({ exec });
    void catalog.apply([a]).catch(() => undefined);
    void catalog.apply([a]);
    await catalog.drain();
    expect(calls).toBe(2);
    expect(catalog.entities).toHaveLength(1);
  });
});
