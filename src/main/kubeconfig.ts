import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { renameWithRetry } from "./fs-util";

export interface ClusterEndpoint {
  server: string;
  /** Base64 CA bundle; empty when unknown. */
  certificateAuthorityData: string;
}

/** Admin credentials as PEM text (already decoded from base64). */
export interface AdminSecret {
  clientCertificateData?: string;
  clientKeyData?: string;
  token?: string;
  /** ISO time the broker fetched it; set only on the cached copy, never sent to the helper. */
  fetchedAt?: string;
}

export interface ExecTarget {
  execPath: string;
  helperPath: string;
  endpoint: string;
  nonce: string;
}

interface RawKubeconfig {
  clusters?: Array<{ cluster?: { server?: unknown; "certificate-authority-data"?: unknown } }>;
  users?: Array<{ user?: { "client-certificate-data"?: unknown; "client-key-data"?: unknown; token?: unknown } }>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const fromBase64 = (v: unknown): string | undefined => {
  const s = str(v);
  return s === undefined ? undefined : Buffer.from(s, "base64").toString("utf8");
};

/** Parses a base64 kubeconfig from listClusterAdmin/UserCredential. Error messages never echo input. */
export function parseAksKubeconfig(base64: string): { endpoint: ClusterEndpoint; secret: AdminSecret } {
  let doc: RawKubeconfig | null;
  try {
    doc = parse(Buffer.from(base64, "base64").toString("utf8")) as RawKubeconfig | null;
  } catch {
    throw new Error("Cluster credential is not a valid kubeconfig");
  }
  const cluster = doc?.clusters?.[0]?.cluster;
  const server = str(cluster?.server);
  if (!server) throw new Error("Cluster credential has no cluster server");
  const certificateAuthorityData = str(cluster?.["certificate-authority-data"]);
  // Without a CA the server would be checked against the system roots, which any public host passes.
  if (!certificateAuthorityData) throw new Error("Cluster credential has no certificate authority");
  const user = doc?.users?.[0]?.user;
  const secret: AdminSecret = {};
  const cert = fromBase64(user?.["client-certificate-data"]);
  const key = fromBase64(user?.["client-key-data"]);
  const token = str(user?.token);
  if (cert !== undefined) secret.clientCertificateData = cert;
  if (key !== undefined) secret.clientKeyData = key;
  if (token !== undefined) secret.token = token;
  return {
    endpoint: { server, certificateAuthorityData },
    secret,
  };
}

/** Builds a kubeconfig whose only credential is an exec call to the helper; contains no secrets. */
export function buildExecKubeconfig(clusterKey: string, ep: ClusterEndpoint, t: ExecTarget): string {
  const cluster: Record<string, string> = { server: ep.server };
  if (ep.certificateAuthorityData) cluster["certificate-authority-data"] = ep.certificateAuthorityData;
  return stringify({
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: clusterKey, cluster }],
    contexts: [{ name: clusterKey, context: { cluster: clusterKey, user: clusterKey } }],
    "current-context": clusterKey,
    users: [
      {
        name: clusterKey,
        user: {
          exec: {
            apiVersion: "client.authentication.k8s.io/v1",
            command: t.execPath,
            args: [t.helperPath, "--cluster", clusterKey],
            env: [
              { name: "ELECTRON_RUN_AS_NODE", value: "1" },
              { name: "NODE_OPTIONS", value: "" },
              { name: "FREELENS_AKS_ENDPOINT", value: t.endpoint },
              { name: "FREELENS_AKS_NONCE", value: t.nonce },
            ],
            interactiveMode: "Never",
            provideClusterInfo: false,
          },
        },
      },
    ],
  });
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A single path segment that stays inside its parent: safe characters only, and neither `.` nor `..`. */
export function isSafeSegment(value: string): boolean {
  return SEGMENT.test(value) && value !== "." && value !== "..";
}

export class KubeconfigWriter {
  constructor(private readonly rootDir: string) {}

  /** Tenant IDs come from ARM and the user-writable store, so both segments are checked before joining. */
  pathFor(tenantId: string, clusterKey: string): string {
    if (!isSafeSegment(tenantId) || !isSafeSegment(clusterKey)) throw new Error("Invalid kubeconfig path segment");
    return join(this.rootDir, tenantId, `${clusterKey}.yaml`);
  }

  async write(tenantId: string, clusterKey: string, content: string): Promise<{ path: string; changed: boolean }> {
    const path = this.pathFor(tenantId, clusterKey);
    const data = Buffer.from(content, "utf8");
    try {
      if ((await readFile(path)).equals(data)) return { path, changed: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await mkdir(join(this.rootDir, tenantId), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      await writeFile(tmp, data, { mode: 0o600 });
      await renameWithRetry(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return { path, changed: true };
  }

  async remove(tenantId: string, clusterKey: string): Promise<void> {
    await rm(this.pathFor(tenantId, clusterKey), { force: true });
  }

  async listKeys(): Promise<Array<{ tenantId: string; clusterKey: string }>> {
    const result: Array<{ tenantId: string; clusterKey: string }> = [];
    let tenants;
    try {
      tenants = await readdir(this.rootDir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return result;
      throw e;
    }
    for (const tenant of tenants) {
      // Only names this writer could have created, so remove() never gets a path it would refuse.
      if (!tenant.isDirectory() || !isSafeSegment(tenant.name)) continue;
      for (const file of await readdir(join(this.rootDir, tenant.name), { withFileTypes: true })) {
        const clusterKey = file.name.slice(0, -".yaml".length);
        if (file.isFile() && file.name.endsWith(".yaml") && isSafeSegment(clusterKey)) {
          result.push({ tenantId: tenant.name, clusterKey });
        }
      }
    }
    return result;
  }
}
