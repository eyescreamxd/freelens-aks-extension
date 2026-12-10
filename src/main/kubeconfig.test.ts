import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { deriveClusterKey } from "../helper/protocol";
import { buildExecKubeconfig, KubeconfigWriter, parseAksKubeconfig } from "./kubeconfig";

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

const CERT = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
const KEY = "-----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY-----\n";
const CA = b64("-----BEGIN CERTIFICATE-----\nCCCC\n-----END CERTIFICATE-----\n");

function fixture(
  opts: { token?: string; server?: string | null; withCerts?: boolean; ca?: string | null } = {},
): string {
  const cluster: Record<string, string> = {};
  if (opts.ca !== null) cluster["certificate-authority-data"] = opts.ca ?? CA;
  if (opts.server !== null) cluster.server = opts.server ?? "https://demo-dns-0000.hcp.westeurope.azmk8s.io:443";
  const user: Record<string, string> = {};
  if (opts.withCerts !== false) {
    user["client-certificate-data"] = b64(CERT);
    user["client-key-data"] = b64(KEY);
  }
  if (opts.token) user.token = opts.token;
  const doc = {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: "demo", cluster }],
    contexts: [{ name: "demo-admin", context: { cluster: "demo", user: "clusterAdmin_rg_demo" } }],
    "current-context": "demo-admin",
    users: [{ name: "clusterAdmin_rg_demo", user }],
  };
  return b64(JSON.stringify(doc));
}

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const K1 = "1".repeat(64);
const K2 = "2".repeat(64);

describe("parseAksKubeconfig", () => {
  it("extracts endpoint and decodes PEM secrets", () => {
    const { endpoint, secret } = parseAksKubeconfig(fixture({ token: "tok-123" }));
    expect(endpoint.server).toBe("https://demo-dns-0000.hcp.westeurope.azmk8s.io:443");
    expect(endpoint.certificateAuthorityData).toBe(CA);
    expect(secret.clientKeyData?.startsWith("-----BEGIN")).toBe(true);
    expect(secret.clientKeyData).toBe(KEY);
    expect(secret.clientCertificateData).toBe(CERT);
    expect(secret.token).toBe("tok-123");
  });

  it("allows missing certificates and token", () => {
    const { secret } = parseAksKubeconfig(fixture({ withCerts: false }));
    expect(secret).toEqual({});
  });

  it("throws without leaking input when the server is missing", () => {
    const input = fixture({ server: null, token: "tok-secret-xyz" });
    let message = "";
    try {
      parseAksKubeconfig(input);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("tok-secret-xyz");
    expect(message).not.toContain(input);
    expect(message).not.toContain("BBBB");
  });

  it.each([
    ["missing", null],
    ["empty", ""],
  ])("throws without leaking input when the CA is %s", (_name, ca) => {
    const input = fixture({ ca, token: "tok-secret-xyz" });
    expect(() => parseAksKubeconfig(input)).toThrow(/^Cluster credential has no certificate authority$/);
  });

  it("throws when there are no clusters", () => {
    expect(() => parseAksKubeconfig(b64("apiVersion: v1\nclusters: []\n"))).toThrow();
  });
});

describe("buildExecKubeconfig", () => {
  const ep = { server: "https://example.invalid:443", certificateAuthorityData: CA };
  const target = {
    execPath: "/opt/Freelens/freelens",
    helperPath: "/ext/bin/helper.mjs",
    endpoint: "/tmp/s.sock",
    nonce: "n0nce-n0nce-n0nce-n0nce-n0nce-n0nce",
  };

  it("builds a secret-free exec kubeconfig", () => {
    const text = buildExecKubeconfig("abc123", ep, target);
    const doc = parse(text);
    expect(doc.clusters[0].name).toBe("abc123");
    expect(doc.clusters[0].cluster.server).toBe(ep.server);
    expect(doc.clusters[0].cluster["certificate-authority-data"]).toBe(CA);
    expect(doc.contexts[0].name).toBe("abc123");
    expect(doc.contexts[0].context).toEqual({ cluster: "abc123", user: "abc123" });
    expect(doc.users[0].name).toBe("abc123");
    expect(doc["current-context"]).toBe("abc123");
    const exec = doc.users[0].user.exec;
    expect(exec.apiVersion).toBe("client.authentication.k8s.io/v1");
    expect(exec.command).toBe(target.execPath);
    expect(exec.args).toEqual([target.helperPath, "--cluster", "abc123"]);
    expect(exec.interactiveMode).toBe("Never");
    expect(exec.provideClusterInfo).toBe(false);
    expect(exec.env).toEqual([
      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      { name: "NODE_OPTIONS", value: "" },
      { name: "FREELENS_AKS_ENDPOINT", value: target.endpoint },
      { name: "FREELENS_AKS_KEY", value: deriveClusterKey(target.nonce, "abc123") },
    ]);
    expect(text).not.toContain(target.nonce);
    expect(text).not.toContain("client-key-data");
    expect(text).not.toContain("client-certificate-data");
    expect(text).not.toContain("token:");
  });

  it("round-trips paths and values that YAML would otherwise misread", () => {
    const tricky = {
      execPath: "C:\\Program Files\\Freelens: beta #2\\Freelens.exe",
      helperPath: '/Users/Zoë O\'Neil/"data"/- bin/helper.mjs',
      endpoint: "\\\\.\\pipe\\freelens-aks-0123456789abcdef",
      nonce: "0".repeat(64),
    };
    const doc = parse(buildExecKubeconfig("k", { server: "https://h:443", certificateAuthorityData: "" }, tricky));
    const exec = doc.users[0].user.exec;
    expect(exec.command).toBe(tricky.execPath);
    expect(exec.args[0]).toBe(tricky.helperPath);
    expect(exec.env[2].value).toBe(tricky.endpoint);
    expect(exec.env[3].value).toBe(deriveClusterKey(tricky.nonce, "k"));
    expect(exec.env[1].value).toBe("");
  });

  it("omits certificate-authority-data when CA is empty", () => {
    const doc = parse(buildExecKubeconfig("k", { ...ep, certificateAuthorityData: "" }, target));
    expect("certificate-authority-data" in doc.clusters[0].cluster).toBe(false);
  });
});

describe("KubeconfigWriter", () => {
  let root: string;
  let writer: KubeconfigWriter;
  beforeEach(async () => {
    root = join(await mkdtemp(join(tmpdir(), "kc-")), "kubeconfigs");
    writer = new KubeconfigWriter(root);
  });
  afterEach(async () => {
    await rm(join(root, ".."), { recursive: true, force: true });
  });

  it("pruneEmptyDirs removes empty tenant folders and keeps every folder with something in it", async () => {
    await writer.write(T1, K1, "a: 1\n");
    await writer.write(T2, K2, "a: 2\n");
    await writer.remove(T2, K2);
    await mkdir(join(root, "not-a-tenant"));
    await writer.pruneEmptyDirs();
    expect((await readdir(root)).sort()).toEqual([T1, "not-a-tenant"].sort());
    await writer.remove(T1, K1);
    await writer.pruneEmptyDirs();
    expect(await readdir(root)).toEqual(["not-a-tenant"]);
  });

  it("pruneEmptyDirs does nothing when the root folder does not exist", async () => {
    await expect(writer.pruneEmptyDirs()).resolves.toBeUndefined();
  });

  it("writes, then skips identical content", async () => {
    const first = await writer.write(T1, K1, "a: 1\n");
    expect(first).toEqual({ path: join(root, T1, `${K1}.yaml`), changed: true });
    expect(writer.pathFor(T1, K1)).toBe(first.path);
    const before = (await stat(first.path)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const second = await writer.write(T1, K1, "a: 1\n");
    expect(second.changed).toBe(false);
    expect((await stat(first.path)).mtimeMs).toBe(before);
    const third = await writer.write(T1, K1, "a: 2\n");
    expect(third.changed).toBe(true);
    expect(await readdir(join(root, T1))).toEqual([`${K1}.yaml`]);
  });

  it.skipIf(process.platform === "win32")("uses restrictive modes", async () => {
    const { path } = await writer.write(T1, K1, "a: 1\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, T1))).mode & 0o777).toBe(0o700);
  });

  it("remove tolerates a missing file", async () => {
    await expect(writer.remove(T1, K2)).resolves.toBeUndefined();
    await writer.write(T1, K1, "a: 1\n");
    await writer.remove(T1, K1);
    expect(await writer.listKeys()).toEqual([]);
  });

  it.each([".", "..", "../x", "a/b", "a\\b", "", "t 1", "c:"])("refuses the path segment %j", (segment) => {
    expect(() => writer.pathFor(segment, K1)).toThrow("Invalid kubeconfig path segment");
    expect(() => writer.pathFor(T1, segment)).toThrow("Invalid kubeconfig path segment");
  });

  it.each(["t1", "contoso.onmicrosoft.com", `${T1}x`])("refuses the tenant ID %j, which is not a GUID", (tenantId) => {
    expect(() => writer.pathFor(tenantId, K1)).toThrow("Invalid kubeconfig path segment");
  });

  it.each(["k1", "A".repeat(64), "1".repeat(63)])(
    "refuses the cluster key %j, which is not 64 lowercase hex",
    (key) => {
      expect(() => writer.pathFor(T1, key)).toThrow("Invalid kubeconfig path segment");
    },
  );

  it.skipIf(process.platform === "win32")("tightens existing folders to 0700", async () => {
    await mkdir(join(root, T1), { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    await chmod(join(root, T1), 0o755);
    await writer.write(T1, K1, "a\n");
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, T1))).mode & 0o777).toBe(0o700);
  });

  it("writes nothing outside its root for a hostile tenant ID", async () => {
    await expect(writer.write("..", K1, "a\n")).rejects.toThrow("Invalid kubeconfig path segment");
    await expect(readdir(join(root, ".."))).resolves.not.toContain(`${K1}.yaml`);
  });

  it("listKeys skips directories and files whose names are not safe segments", async () => {
    await writer.write(T1, K1, "a\n");
    await mkdir(join(root, "bad name"), { recursive: true });
    await writeFile(join(root, "bad name", `${K2}.yaml`), "x");
    await writeFile(join(root, T1, "bad key.yaml"), "x");
    await writeFile(join(root, T1, "k3.yaml"), "x");
    await mkdir(join(root, "t9"), { recursive: true });
    await writeFile(join(root, "t9", `${K2}.yaml`), "x");
    expect(await writer.listKeys()).toEqual([{ tenantId: T1, clusterKey: K1 }]);
  });

  it("listKeys returns written pairs only", async () => {
    expect(await writer.listKeys()).toEqual([]);
    await writer.write(T1, K1, "a\n");
    await writer.write(T2, K2, "b\n");
    await mkdir(join(root, T1), { recursive: true });
    await writeFile(join(root, T1, `${K1}.yaml.tmp-abc`), "x");
    await writeFile(join(root, T1, "notes.txt"), "x");
    const keys = await writer.listKeys();
    expect(keys.sort((a, b) => a.tenantId.localeCompare(b.tenantId))).toEqual([
      { tenantId: T1, clusterKey: K1 },
      { tenantId: T2, clusterKey: K2 },
    ]);
  });
});
