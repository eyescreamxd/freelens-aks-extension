import { X509Certificate } from "node:crypto";
import { selectAccount, selectAuthMode, selectServerKind } from "../common/model";
import { AKS_SCOPE, type AuthService, NeedsSignInError } from "./auth";
import { type AdminSecret, parseAksKubeconfig } from "./kubeconfig";

import type { AksCluster, ClusterInfo, ClusterOverrides } from "../common/model";
import type { ExecCredentialStatus } from "../helper/protocol";
import type { ArmClient } from "./arm-client";
import type { SecretStore } from "./secret-store";

/** Cached admin credentials expiring within this window count as missing. */
const ADMIN_EXPIRY_WINDOW_MS = 60 * 60_000;

export interface CredentialBrokerDeps {
  auth: Pick<AuthService, "getToken">;
  armFor: (accountId: string) => Pick<ArmClient, "listAdminCredential">;
  secrets: Pick<SecretStore, "getAdmin" | "setAdmin" | "deleteAdmin">;
  getCluster: (key: string) => AksCluster | undefined;
  getOverrides: (key: string) => ClusterOverrides | undefined;
  getInfo: (key: string) => ClusterInfo | undefined;
  onNeedsSignIn: (accountId: string, tenantId?: string) => void;
  now?: () => Date;
}

/** Returns the certificate expiry, or undefined when the PEM cannot be parsed. Never echoes input. */
function certExpiry(pem: string): Date | undefined {
  try {
    return new X509Certificate(pem).validToDate;
  } catch {
    return undefined;
  }
}

/** A usable secret has a token or a cert/key pair, never a lone cert or key, and a parsable cert. */
function isUsable(secret: AdminSecret): boolean {
  const { clientCertificateData: cert, clientKeyData: key, token } = secret;
  if ((cert === undefined) !== (key === undefined)) return false;
  if (cert !== undefined && certExpiry(cert) === undefined) return false;
  return cert !== undefined || token !== undefined;
}

function toStatus(secret: AdminSecret, expiry: Date | undefined): ExecCredentialStatus {
  const status: ExecCredentialStatus = {};
  if (secret.clientCertificateData !== undefined) status.clientCertificateData = secret.clientCertificateData;
  if (secret.clientKeyData !== undefined) status.clientKeyData = secret.clientKeyData;
  if (secret.token !== undefined) status.token = secret.token;
  if (expiry !== undefined) status.expirationTimestamp = expiry.toISOString();
  return status;
}

export class CredentialBroker {
  private readonly inflight = new Map<string, Promise<ExecCredentialStatus>>();

  constructor(private readonly deps: CredentialBrokerDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  async resolve(clusterKey: string): Promise<ExecCredentialStatus> {
    const cluster = this.deps.getCluster(clusterKey);
    if (!cluster) throw new Error("Unknown cluster");
    const info = this.deps.getInfo(clusterKey);
    if (info === undefined || info.error !== undefined || Object.keys(info.endpoints).length === 0) {
      throw new Error("No access to this cluster's configuration (listClusterUserCredential)");
    }
    const overrides = this.deps.getOverrides(clusterKey);
    const mode = selectAuthMode(cluster, overrides);
    if (mode === undefined) throw new Error("Cluster cannot be connected: no supported sign-in mode");
    const accountId = selectAccount(cluster, overrides);
    if (accountId === undefined) throw new Error("No signed-in Azure account can reach this cluster");
    if (mode === "entra") return this.entra(cluster, accountId);
    return this.admin(clusterKey, cluster, overrides, accountId);
  }

  async resetAdmin(clusterKey: string): Promise<void> {
    await this.deps.secrets.deleteAdmin(clusterKey);
  }

  private async entra(cluster: AksCluster, accountId: string): Promise<ExecCredentialStatus> {
    try {
      const { token, expiresOn } = await this.deps.auth.getToken(AKS_SCOPE, accountId, cluster.tenantId);
      return { token, expirationTimestamp: expiresOn.toISOString() };
    } catch (error) {
      if (error instanceof NeedsSignInError) {
        this.deps.onNeedsSignIn(accountId, cluster.tenantId);
        throw new Error("Sign in to Azure again in Freelens (AKS connector)");
      }
      throw error;
    }
  }

  /** Concurrent callers for one cluster share a single cache read and ARM fetch. */
  private admin(
    key: string,
    cluster: AksCluster,
    overrides: ClusterOverrides | undefined,
    accountId: string,
  ): Promise<ExecCredentialStatus> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const run = this.loadAdmin(key, cluster, overrides, accountId).finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  private async loadAdmin(
    key: string,
    cluster: AksCluster,
    overrides: ClusterOverrides | undefined,
    accountId: string,
  ): Promise<ExecCredentialStatus> {
    const cached = await this.deps.secrets.getAdmin(key);
    if (cached && isUsable(cached)) {
      if (cached.clientCertificateData === undefined) return toStatus(cached, undefined);
      const expiry = certExpiry(cached.clientCertificateData);
      if (expiry !== undefined && expiry.getTime() - this.now().getTime() > ADMIN_EXPIRY_WINDOW_MS) {
        return toStatus(cached, expiry);
      }
    }
    const server = selectServerKind(cluster, overrides);
    if (server === undefined) throw new Error("Cluster has no reachable API server address");
    const kubeconfig = await this.deps
      .armFor(accountId)
      .listAdminCredential(cluster.tenantId, cluster.resourceId, server);
    const { secret } = parseAksKubeconfig(kubeconfig);
    if (!isUsable(secret)) throw new Error("Cluster admin credential contains no usable credential");
    await this.deps.secrets.setAdmin(key, secret);
    const expiry = secret.clientCertificateData === undefined ? undefined : certExpiry(secret.clientCertificateData);
    return toStatus(secret, expiry);
  }
}
