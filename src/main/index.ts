import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { safeStorage, shell } from "electron";
import { type AksStatus, IPC } from "../common/ipc";
import { resolveClientId } from "../common/model";
import { AksStore } from "../common/store";
import { ArmClient } from "./arm-client";
import { ARM_SCOPE, AuthService } from "./auth";
import { CredentialBroker } from "./broker";
import { AksCatalog } from "./catalog";
import { AksController, errorMessage } from "./controller";
import { resolveCredentials } from "./credentials";
import { DiscoveryService } from "./discovery";
import { openEndpoint } from "./endpoint";
import { bindHandlers, createHandlers, createUnavailableHandlers } from "./handlers";
import { HelperServer, prepareEndpointDir } from "./helper-server";
import { KubeconfigWriter } from "./kubeconfig";
import { SecretStore } from "./secret-store";
import { installHelper, selfTestHelper } from "./self-test";

import type { CredentialsLike } from "./secret-store";

const INVALID_CLIENT_ID_NOTICE = "Invalid client ID in settings; using the default";

class AksIpc extends Main.Ipc {}

const CATALOG_SOURCE = "clusters";

const clusterKeyOf = (resourceId: string): string =>
  createHash("sha256").update(resourceId.toLowerCase()).digest("hex");

/** Opens only https URLs, which is all MSAL's authorization request ever is. */
async function openInBrowser(url: string): Promise<void> {
  if (new URL(url).protocol !== "https:") throw new Error("Refusing to open a non-https sign-in URL");
  await shell.openExternal(url);
}

/** A cluster the host is connected or connecting to (C5). */
function isConnected(key: string): boolean {
  const { ClusterConnectionStatus } = Common.Clusters;
  const status = Main.Catalog.getClusterById(key)?.status;
  return status === ClusterConnectionStatus.CONNECTED || status === ClusterConnectionStatus.CONNECTING;
}

/** Copies the helper bundle next to the extension's files and checks that Freelens can run it as Node. */
async function prepareHelper(helperPath: string): Promise<AksStatus["helper"]> {
  try {
    await installHelper(path.join(import.meta.dirname, "helper.js"), helperPath);
    return (await selfTestHelper(process.execPath, helperPath)) ? "ok" : "failed";
  } catch (error) {
    Common.logger.warn(`[AKS-CONNECTOR]: installing the exec helper failed: ${errorMessage(error)}`);
    return "failed";
  }
}

export default class AksMain extends Main.LensExtension {
  private server: HelperServer | undefined;
  private catalogAdded = false;
  private active = false;
  private disposeStatus: (() => void) | undefined;

  async onActivate(): Promise<void> {
    this.active = true;
    const folder = await this.getExtensionFileFolder();
    const store = AksStore.getInstanceOrCreate<AksStore>();
    store.loadExtension(this);
    const ipc = AksIpc.createInstance(this);
    const handle = (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>): void =>
      ipc.handle(channel, handler);

    // Common.Credentials is newer than the 2.0.0 declaration; resolveCredentials falls back to safeStorage without it.
    const hostCredentials = (Common as unknown as { Credentials?: { forExtension(ext: object): CredentialsLike } })
      .Credentials;
    const { credentials, source } = await resolveCredentials({
      hostCredentials,
      extension: this,
      safeStorage,
      folder,
      platform: process.platform,
    });
    const secrets = new SecretStore(credentials);
    const helperPath = path.join(folder, "bin", "helper.js");

    if (!(await secrets.isAvailable().catch(() => false))) {
      // No sign-in, no nonce, no server and no catalog: only the status, so the UI can explain why.
      const status: AksStatus = {
        storage: "unavailable",
        storageSource: source,
        helper: "failed",
        endpoint: "stopped",
        accounts: [],
        refreshing: false,
        signingIn: false,
      };
      bindHandlers(
        handle,
        createUnavailableHandlers(() => status),
      );
      status.helper = await prepareHelper(helperPath);
      ipc.broadcast(IPC.statusChanged, status);
      return;
    }

    let nonce = await secrets.getOrCreateNonce();
    let endpoint: string | undefined;

    const resolved = resolveClientId(store.clientId);
    const auth = new AuthService({
      clientId: resolved.clientId,
      secrets,
      openBrowser: openInBrowser,
      getOrder: () => store.accountOrder,
      setOrder: (ids) => store.setAccountOrder(ids),
    });
    const armClients = new Map<string, ArmClient>();
    const armFor = (accountId: string): ArmClient => {
      let arm = armClients.get(accountId);
      if (arm === undefined) {
        arm = new ArmClient({
          fetch: globalThis.fetch,
          getToken: async (tenantId) => (await auth.getToken(ARM_SCOPE, accountId, tenantId)).token,
        });
        armClients.set(accountId, arm);
      }
      return arm;
    };
    const getInfo = (key: string) => (Object.hasOwn(store.clusterInfo, key) ? store.clusterInfo[key] : undefined);
    const getOverrides = (key: string) => (Object.hasOwn(store.overrides, key) ? store.overrides[key] : undefined);
    const getCluster = (key: string) => (Object.hasOwn(store.clusters, key) ? store.clusters[key] : undefined);

    const discovery = new DiscoveryService({
      accounts: () => auth.accounts(),
      armFor,
      clusterKey: clusterKeyOf,
      concurrency: store.concurrency,
      getInfo,
      setInfo: (key, info) => store.setInfo(key, info),
      getOverrides,
    });
    const writer = new KubeconfigWriter(path.join(folder, "kubeconfigs"));
    const catalog = new AksCatalog({
      writer,
      exec: async () => {
        if (endpoint === undefined) throw new Error("Credential endpoint is not running");
        return { execPath: process.execPath, helperPath, endpoint, nonce };
      },
      usernameOf: (accountId) => controller.usernameOf(accountId),
      getInfo,
      getOverrides,
      isConnected,
    });
    const controller = new AksController({
      discovery,
      catalog,
      writer,
      store,
      initial: { storage: "available", storageSource: source, helper: "failed", endpoint: "stopped" },
    });
    const broker = new CredentialBroker({
      auth,
      armFor,
      secrets,
      getCluster,
      getOverrides,
      getInfo,
      onNeedsSignIn: (accountId, tenantId) => controller.markNeedsSignIn(accountId, tenantId),
    });

    this.disposeStatus = controller.onChange((status) => ipc.broadcast(IPC.statusChanged, status));
    bindHandlers(
      handle,
      createHandlers({
        controller,
        auth,
        discovery,
        broker,
        catalog,
        secrets,
        store,
        setNonce: (next) => {
          nonce = next;
        },
        forgetAccount: (accountId) => armClients.delete(accountId),
      }),
    );

    controller.update({ helper: await prepareHelper(helperPath) });

    try {
      const opened = await openEndpoint({
        platform: process.platform,
        base: process.platform === "linux" && process.env.XDG_RUNTIME_DIR ? process.env.XDG_RUNTIME_DIR : os.tmpdir(),
        uid: process.getuid?.(),
        getId: () => store.endpointId,
        setId: (id) => store.setEndpointId(id),
        newId: () => randomBytes(8).toString("hex"),
        prepareDir: prepareEndpointDir,
        createServer: (at) =>
          new HelperServer({
            endpoint: at,
            getNonce: () => nonce,
            resolve: (key) => broker.resolve(key),
            isKnown: (key) => Object.hasOwn(store.clusters, key),
            onError: () =>
              controller.update({ endpoint: "failed", error: "Credential endpoint could not be reopened" }),
          }),
      });
      if (!this.active) {
        // Deactivated while starting: do not leave a credential server behind.
        await opened.server.stop();
        return;
      }
      this.server = opened.server;
      endpoint = opened.endpoint;
      controller.update({
        endpoint: "ok",
        // The catalog apply below rewrites every kubeconfig with the new endpoint.
        notice: opened.reassigned
          ? "The credential endpoint was reassigned; kubeconfigs were rewritten"
          : resolved.invalid
            ? INVALID_CLIENT_ID_NOTICE
            : undefined,
      });
    } catch (error) {
      Common.logger.warn(`[AKS-CONNECTOR]: the credential endpoint did not start: ${errorMessage(error)}`);
      controller.update({ endpoint: "failed", error: "Credential endpoint did not start" });
    }

    this.addCatalogSource(CATALOG_SOURCE, catalog.entities);
    this.catalogAdded = true;

    try {
      const accounts = await auth.accounts();
      controller.seedAccounts(accounts);
      await controller.applyAll();
      // Not awaited: activation does not wait for ARM. Failures land in the status.
      if (accounts.length > 0) void controller.refresh().catch(() => undefined);
    } catch (error) {
      controller.update({ error: errorMessage(error) });
    }
  }

  async onDeactivate(): Promise<void> {
    this.active = false;
    this.disposeStatus?.();
    this.disposeStatus = undefined;
    const server = this.server;
    this.server = undefined;
    await server?.stop();
    if (this.catalogAdded) this.removeCatalogSource(CATALOG_SOURCE);
    this.catalogAdded = false;
    // The host removes the IPC handlers with its disposers right after this. Kubeconfig files stay, so connected
    // clusters survive a reload.
  }
}
