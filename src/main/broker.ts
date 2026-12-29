import { X509Certificate } from "node:crypto";
import { selectAccount, selectAuthMode, selectServerKind, wantsPublicFqdn } from "../common/model";
import { AKS_SCOPE, type AuthService, NeedsSignInError } from "./auth";
import { type AdminSecret, parseAksKubeconfig } from "./kubeconfig";

import type { AksCluster, ClusterInfo, ClusterOverrides } from "../common/model";
import type { ExecCredentialStatus } from "../helper/protocol";
import type { ArmClient } from "./arm-client";
import type { SecretStore } from "./secret-store";

/** Cached admin credentials expiring within this window count as missing. */
const ADMIN_EXPIRY_WINDOW_MS = 60 * 60_000;
/** A token-only admin secret carries no expiry of its own; it is treated as expiring this long after its fetch. */
const TOKEN_ONLY_LIFETIME_MS = 24 * 60 * 60_000;

export interface CredentialBrokerDeps {
  auth: Pick<AuthService, "getToken">;
  armFor: (accountId: string) => Pick<ArmClient, "listAdminCredential">;
  secrets: Pick<SecretStore, "getAdmin" | "setAdmin" | "deleteAdmin">;
  getCluster: (key: string) => AksCluster | undefined;
  getOverrides: (key: string) => ClusterOverrides | undefined;
  getInfo: (key: string) => ClusterInfo | undefined;
  onNeedsSignIn: (accountId: string, tenantId?: string) => void;
  /** True while discovery says the account, or its access to the tenant, needs a new sign-in. */
  needsSignIn: (accountId: string, tenantId: string) => boolean;
  /**
   * Whether the API server accepts a connection from this machine, checked before a credential is handed out, so a
   * cluster that the network cannot reach fails with its reason instead of the host's 30 s timeout. Omitted: no check.
   */
  checkReachable?: (server: string) => Promise<boolean>;
  /** Writes a line to the extension's events. */
  log?: (message: string) => void;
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

/** When a token-only secret counts as expired, or undefined when its fetch time is missing, unparsable or ahead. */
function tokenExpiry(secret: AdminSecret, now: Date): Date | undefined {
  const fetched = typeof secret.fetchedAt === "string" ? Date.parse(secret.fetchedAt) : Number.NaN;
  if (Number.isNaN(fetched) || fetched > now.getTime()) return undefined;
  return new Date(fetched + TOKEN_ONLY_LIFETIME_MS);
}

function toStatus(secret: AdminSecret, expiry: Date | undefined): ExecCredentialStatus {
  const status: ExecCredentialStatus = {};
  if (secret.clientCertificateData !== undefined) status.clientCertificateData = secret.clientCertificateData;
  if (secret.clientKeyData !== undefined) status.clientKeyData = secret.clientKeyData;
  if (secret.token !== undefined) status.token = secret.token;
  if (expiry !== undefined) status.expirationTimestamp = expiry.toISOString();
  return status;
}

const SIGN_IN_AGAIN = "Sign in to Azure again in Freelens (AKS connector)";

/**
 * Why the API server does not answer, from what the cluster's settings say. It never names the addresses a cluster
 * allows: those are the owner's network detail.
 */
function unreachableMessage(c: AksCluster, server: string): string {
  const host = URL.canParse(server) ? new URL(server).hostname : server;
  const lead = `The cluster's API server (${host}) does not answer from this network.`;
  if (c.ipRestricted === true) {
    return `${lead} The cluster allows only some IP addresses, and this machine's public address is not one of them: ask an owner of the cluster to allow it, or connect through a network that is allowed.`;
  }
  if (c.privateCluster) {
    return `${lead} The cluster is private: connect to its virtual network first, for example over a VPN.`;
  }
  return `${lead} Check this machine's network connection and firewall.`;
}

/** Thrown to a request whose admin fetch was overtaken by a reset or a sign-out; nothing was cached. */
const RESET_DURING_FETCH = "Admin credentials were reset during the request; try again";
/** Thrown to a request whose Entra token was fetched across a sign-out or a reset: it is not handed out. */
const SIGNED_OUT_DURING_FETCH = "The account was signed out or reset during the request; try again";

export class CredentialBroker {
  private readonly inflight = new Map<string, Promise<ExecCredentialStatus>>();
  /** Bumped by invalidateAll(): sign-out, refresh of a cluster config, deactivation. */
  private epoch = 0;
  /** Bumped per cluster by resetAdmin(). */
  private readonly generations = new Map<string, number>();
  /** Above zero while withAdminWritesBlocked() runs a task: no admin secret is stored or handed out. */
  private blocked = 0;

  constructor(private readonly deps: CredentialBrokerDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  async resolve(clusterKey: string): Promise<ExecCredentialStatus> {
    const cluster = this.deps.getCluster(clusterKey);
    if (!cluster) throw new Error("Unknown cluster");
    const info = this.deps.getInfo(clusterKey);
    if (info?.retry === true && info.error !== undefined) {
      throw new Error(`The cluster's configuration could not be fetched; refresh to try again (${info.error})`);
    }
    if (info === undefined || info.error !== undefined || Object.keys(info.endpoints).length === 0) {
      // The recorded error names the credential calls Azure refused; without one, the config was never fetched.
      const detail = info?.error ?? "not fetched yet";
      throw new Error(`No access to this cluster's configuration (${detail}); ask for the Azure role, then refresh`);
    }
    const overrides = this.deps.getOverrides(clusterKey);
    const mode = selectAuthMode(cluster, overrides);
    if (mode === undefined) throw new Error("Cluster cannot be connected: no supported sign-in mode");
    const accountId = selectAccount(cluster, overrides);
    if (accountId === undefined) throw new Error("No signed-in Azure account can reach this cluster");
    // Awaited only when a check is set: without one, the order of the steps below stays as it was.
    if (this.deps.checkReachable !== undefined) await this.requireReachable(cluster, overrides, info);
    if (mode === "entra") return this.entra(cluster, accountId);
    return this.admin(clusterKey, cluster, overrides, accountId);
  }

  /** Throws, with the reason, when the API server that the kubeconfig names does not answer from this machine. */
  private async requireReachable(
    cluster: AksCluster,
    overrides: ClusterOverrides | undefined,
    info: ClusterInfo,
  ): Promise<void> {
    const check = this.deps.checkReachable;
    const server =
      info.endpoints[selectServerKind(cluster, overrides) ?? "public"]?.server ??
      Object.values(info.endpoints)[0]?.server;
    if (check === undefined || server === undefined || (await check(server))) return;
    const message = unreachableMessage(cluster, server);
    this.deps.log?.(`[AKS-CONNECTOR]: connect to cluster ${cluster.name}: ${message}`);
    throw new Error(message);
  }

  /** Drops the cached admin secret; a fetch in flight for this cluster neither caches nor answers. */
  async resetAdmin(clusterKey: string): Promise<void> {
    this.generations.set(clusterKey, (this.generations.get(clusterKey) ?? 0) + 1);
    this.inflight.delete(clusterKey);
    await this.deps.secrets.deleteAdmin(clusterKey);
  }

  /** Every admin fetch in flight neither caches nor answers; later requests start fresh. */
  invalidateAll(): void {
    this.epoch++;
    this.inflight.clear();
  }

  /**
   * Runs `task` (a sign-out) so that no admin secret is stored or handed out from before it starts until after it
   * ends: fetches in flight, and fetches that start while it runs, neither cache nor answer. Without this, a fetch
   * starting after an invalidateAll() but finishing after the task deleted the keys would write its secret back.
   */
  async withAdminWritesBlocked<T>(task: () => Promise<T>): Promise<T> {
    this.invalidateAll();
    this.blocked++;
    try {
      return await task();
    } finally {
      this.blocked--;
      // A fetch that started while blocked captured a generation that this bump makes stale.
      this.invalidateAll();
    }
  }

  private generationOf(key: string): string {
    return `${this.epoch}:${this.generations.get(key) ?? 0}`;
  }

  /** True when a reset, sign-out or deactivation came after `generation` was taken, or one is running now. */
  private isStale(key: string, generation: string): boolean {
    return this.blocked > 0 || this.generationOf(key) !== generation;
  }

  /** A token fetched across a sign-out, a cluster refresh or a deactivation is not handed out (like an admin secret). */
  private async entra(cluster: AksCluster, accountId: string): Promise<ExecCredentialStatus> {
    const generation = this.generationOf(cluster.key);
    try {
      const { token, expiresOn } = await this.deps.auth.getToken(AKS_SCOPE, accountId, cluster.tenantId);
      if (this.isStale(cluster.key, generation)) throw new Error(SIGNED_OUT_DURING_FETCH);
      return { token, expirationTimestamp: expiresOn.toISOString() };
    } catch (error) {
      if (error instanceof NeedsSignInError) {
        this.deps.onNeedsSignIn(accountId, cluster.tenantId);
        throw new Error(SIGN_IN_AGAIN);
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
    const run: Promise<ExecCredentialStatus> = this.loadAdmin(key, cluster, overrides, accountId).finally(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    });
    this.inflight.set(key, run);
    return run;
  }

  private async loadAdmin(
    key: string,
    cluster: AksCluster,
    overrides: ClusterOverrides | undefined,
    accountId: string,
  ): Promise<ExecCredentialStatus> {
    // An account that must sign in again may have lost access; its cached admin secret is not handed out meanwhile.
    if (this.deps.needsSignIn(accountId, cluster.tenantId)) throw new Error(SIGN_IN_AGAIN);
    const generation = this.generationOf(key);
    const cached = await this.deps.secrets.getAdmin(key);
    // A reset queued its delete behind this read: the secret it read is the one being removed.
    if (this.isStale(key, generation)) throw new Error(RESET_DURING_FETCH);
    if (cached && isUsable(cached)) {
      const expiry =
        cached.clientCertificateData === undefined
          ? tokenExpiry(cached, this.now())
          : certExpiry(cached.clientCertificateData);
      if (expiry !== undefined && expiry.getTime() - this.now().getTime() > ADMIN_EXPIRY_WINDOW_MS) {
        return toStatus(cached, expiry);
      }
    }
    const server = selectServerKind(cluster, overrides);
    if (server === undefined) throw new Error("Cluster has no reachable API server address");
    const kubeconfig = await this.deps
      .armFor(accountId)
      .listAdminCredential(cluster.tenantId, cluster.resourceId, wantsPublicFqdn(cluster, server));
    const { secret } = parseAksKubeconfig(kubeconfig);
    if (!isUsable(secret)) throw new Error("Cluster admin credential contains no usable credential");
    // Checked and queued in one synchronous step: a reset or sign-out after this point is queued behind the write in
    // SecretStore and removes it; one before it means this secret must be neither stored nor handed out.
    if (this.isStale(key, generation)) throw new Error(RESET_DURING_FETCH);
    const stored: AdminSecret = { ...secret, fetchedAt: this.now().toISOString() };
    await this.deps.secrets.setAdmin(key, stored);
    // A sign-out or reset that began while the write was queued removes the stored copy, and gets no hand-out either.
    if (this.isStale(key, generation)) throw new Error(RESET_DURING_FETCH);
    const expiry =
      stored.clientCertificateData === undefined
        ? tokenExpiry(stored, this.now())
        : certExpiry(stored.clientCertificateData);
    return toStatus(stored, expiry);
  }
}
