import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { app, ipcMain, safeStorage, shell } from "electron";
import { type AksStatus, IPC } from "../common/ipc";
import { clampConcurrency, resolveClientId } from "../common/model";
import { AksStore, STORE_CONFIG_NAME } from "../common/store";
import { deactivateServices, guardActivation, type StoppableServices, startCatalog } from "./activation";
import { ArmClient } from "./arm-client";
import { ARM_SCOPE, AuthService } from "./auth";
import { CredentialBroker } from "./broker";
import { AksCatalog } from "./catalog";
import { AksController, errorMessage } from "./controller";
import { resolveCredentials } from "./credentials";
import { DiscoveryService } from "./discovery";
import { openEndpoint, rotateIfReassigned, sweepStaleEndpointDirs } from "./endpoint";
import { EventLog } from "./event-log";
import { execCommandFor } from "./exec-command";
import { createHandlers, createUnavailableHandlers, type Diagnostics } from "./handlers";
import { gateWrites, hostChannel, type Occupant, releaseChannel, type Takeover, takeOver } from "./handover";
import { HelperServer, prepareEndpointDir } from "./helper-server";
import { createMsalNetworkClient, hostFetch } from "./http";
import { bundleDir } from "./install-paths";
import { KubeconfigWriter } from "./kubeconfig";
import { createReachabilityCheck } from "./reachability";
import { SecretStore } from "./secret-store";
import { installHelper, removeObsoleteHelpers, selfTestCommand } from "./self-test";
import {
  activationEpoch,
  checkReinstall,
  INSTALL_MARKER,
  installPresence,
  managedInstallDirectory,
  nextActivationEpoch,
  readInstallIdentity,
  reinstallMessage,
  UNINSTALL_CHECK_MS,
  UNINSTALL_IDLE_CHECK_MS,
  UNINSTALL_WINDOW_MS,
  unrefSleep,
  watchForUninstall,
  wipeExtensionData,
} from "./uninstall";

import type { CredentialsLike } from "./secret-store";

const INVALID_CLIENT_ID_NOTICE = "Invalid client ID in settings; using the default";
const REASSIGNED_NOTICE = "The credential endpoint was reassigned; kubeconfigs were rewritten";
const RECOVERED_NOTICE = "The credentials file was unreadable and was moved aside; sign in again";
const REOPEN_FAILED = "Credential endpoint could not be reopened";
const NONCE_NOTICE = "The helper secret could not be read and was replaced; kubeconfigs were rewritten";

const LOG = "[AKS-CONNECTOR]";
const WIPED = "its accounts, secrets and clusters were removed";
const NOT_WIPED = "some of its data could not be removed";

/** How long deactivation waits for activation and background work (refresh, catalog, secret writes) to settle. */
const DRAIN_MS = 8_000;

/** The recent events of the extension for the diagnostics panel; every line also goes to the host's log. */
const events = new EventLog(Common.logger);

/** The diagnostics the renderer reads: the recent events, and the folder of the host's logs, opened in the file manager. */
const diagnostics: Diagnostics = {
  events: () => events.entries(),
  openLogFolder: async () => {
    const failure = await shell.openPath(app.getPath("logs"));
    if (failure !== "") throw new Error(`Could not open the log folder: ${failure}`);
  },
};

/** The helper bundle: `.mjs`, so Node runs it as ESM without relying on module syntax detection. */
const HELPER_FILE = "helper.mjs";

/** How long a new activation waits for a previous instance to let go of the IPC channels: past its drain. */
const CLAIM_MS = DRAIN_MS + 7_000;
const CLAIM_STEP_MS = 250;

const STOPPING = "The AKS connector is stopping";

const isFailure = (value: unknown): value is { ok: false; error: string } =>
  typeof value === "object" && value !== null && "ok" in value && value.ok === false && "error" in value;

/** The secret store's writers, sealed like the store's. */
const SECRET_WRITERS = ["writeMsalCache", "setAdmin", "deleteAdmin", "rotateNonce", "clearAll"] as const;
/**
 * The writers whose dropped write a caller must not take for done: a sign-out that the seal cut short would report
 * success while the account's refresh token and admin secrets stay. They reject, so the sign-out fails visibly and the
 * user repeats it in the next instance. `setAdmin` and `rotateNonce` still answer undefined, as their callers expect.
 */
const REFUSED_WHEN_SEALED: ReadonlySet<string> = new Set(["writeMsalCache", "deleteAdmin", "clearAll"]);

/** The store setters: a late step of an instance that was taken over must not reach them. */
const STORE_WRITERS = [
  "setClientId",
  "setConcurrency",
  "setClusters",
  "setInfo",
  "setOverrides",
  "setAccountOrder",
  "setEndpointId",
  "setLastRefresh",
] as const;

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

/** Copies the helper bundle next to the extension's files and checks that the kubeconfig command runs it as Node. */
async function prepareHelper(
  helperPath: string,
  execCommand: { command: string } | { error: string },
): Promise<AksStatus["helper"]> {
  try {
    await installHelper(path.join(bundleDir(), HELPER_FILE), helperPath);
    // Best effort: a leftover file is harmless, so its removal must not fail the helper.
    await removeObsoleteHelpers(path.dirname(helperPath), HELPER_FILE).catch(() => undefined);
    if (await selfTestCommand(execCommand, helperPath)) return "ok";
    // A command that could not be found is logged where it is built; a command that ran and failed is logged here.
    if ("command" in execCommand) {
      events.warn(
        `[AKS-CONNECTOR]: the exec helper failed its self-test with ${execCommand.command} (ELECTRON_RUN_AS_NODE)`,
      );
    }
    return "failed";
  } catch (error) {
    events.warn(`[AKS-CONNECTOR]: installing the exec helper failed: ${errorMessage(error)}`);
    return "failed";
  }
}

export default class AksMain extends Main.LensExtension {
  private server: HelperServer | undefined;
  private catalogAdded = false;
  private active = false;
  /** Bumped by every activation, so a late step of an earlier one sees that it is no longer current. */
  private activations = 0;
  private disposeStatus: (() => void) | undefined;
  private activation: Promise<void> | undefined;
  private services: StoppableServices | undefined;
  /** What an uninstall wipes, kept past deactivation: the extension's folder and the last activation's secrets. */
  private folder: string | undefined;
  private secrets: SecretStore | undefined;
  /** At most one uninstall cleanup per instance. */
  private wiping: Promise<void> | undefined;
  /** Set when activation found this build replaced on disk: the instance then runs nothing. */
  private superseded = false;
  /** Closes the current activation's writes to the store and the secrets; see `stopServing`. */
  private seal: (() => void) | undefined;
  /** What the next instance sees of this one; see `handover.ts`. */
  private readonly occupant: Occupant & { deactivation: Promise<void> | undefined } = {
    stop: () => this.stopServing(),
    seal: () => this.seal?.(),
    deactivation: undefined,
    wiping: () => this.wiping,
  };

  async onActivate(): Promise<void> {
    // Freelens re-enables a superseded build for a moment when the extension is reinstalled while it runs, after
    // deleting that build: the module is still in memory, its files are gone. The new build activates right after.
    if (this.managedDir() !== undefined && !(await installPresence(bundleDir())())) {
      this.superseded = true;
      events.info(`${LOG}: not starting a build that was replaced on disk; the new build starts instead`);
      return;
    }
    this.superseded = false;
    nextActivationEpoch();
    this.active = true;
    this.occupant.deactivation = undefined;
    const id = ++this.activations;
    const run = this.activateServices(() => this.active && this.activations === id);
    this.activation = run;
    return run;
  }

  /**
   * Rejects only when a previous instance keeps the IPC channels past the claim deadline (see `handover.ts`);
   * otherwise, whatever fails, the IPC handlers are registered and the status says what went wrong. `alive` turns
   * false on deactivation or takeover; a setup still running then (a keychain prompt, say) binds nothing and starts
   * nothing.
   */
  private async activateServices(alive: () => boolean): Promise<void> {
    // Open until this activation's work has drained (or a successor took over): a sign-out the drain waits for still
    // writes, a browser sign-in that completes later does not.
    let sealed = false;
    const writable = (): boolean => !sealed;
    this.seal = () => {
      sealed = true;
    };
    // A class per activation: the host keeps one `Main.Ipc` per class, and resets it with the disposers of the
    // instance that created it, which may be an earlier instance still being torn down.
    class AksIpc extends Main.Ipc {}
    const ipc = AksIpc.createInstance(this);
    // An instance that stopped answers nothing more, even before the host removes its handlers.
    // A request that failed goes to the events as well, so the diagnostics panel shows why a sign-in or a refresh did
    // not work; the error is a plain message without tokens, certificates or the nonce (IpcResult).
    const logged = async (channel: string, answer: Promise<unknown>): Promise<unknown> => {
      const result = await answer;
      if (isFailure(result) && channel !== IPC.status && channel !== IPC.events) {
        events.warn(`[AKS-CONNECTOR]: ${channel.replace(/^aks:/, "")} failed: ${result.error}`);
      }
      return result;
    };
    const handle = (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>): void =>
      ipc.handle(channel, (event: unknown, ...args: unknown[]) =>
        alive() ? logged(channel, handler(event, ...args)) : Promise.resolve({ ok: false, error: STOPPING }),
      );
    let source: AksStatus["storageSource"];
    let namingWarned = false;
    // Before anything is read or written: a previous instance still running (lost by the host, or being deactivated)
    // has stopped by the time this returns, or ran out of time to.
    const takeover: Takeover = await takeOver(this.occupant, DRAIN_MS);

    await guardActivation(
      {
        handle,
        broadcast: (status) => ipc.broadcast(IPC.statusChanged, status),
        log: (message) => events.warn(message),
        source: () => source,
        isActive: alive,
        claim: {
          deadlineMs: CLAIM_MS,
          stepMs: CLAIM_STEP_MS,
          release: (channel) => {
            if (!takeover.mayRelease()) return false;
            if (releaseChannel(hostChannel(this.id, channel), ipcMain)) return true;
            if (!namingWarned) {
              namingWarned = true;
              events.warn(`${LOG}: cannot release the IPC channel ${channel}: the host's channel naming changed`);
            }
            return false;
          },
        },
      },
      async (bind) => {
        const folder = await this.getExtensionFileFolder();
        this.folder = folder;
        // Before the store and the accounts load: data an uninstall left (unseen by a running instance) goes first.
        const log = (message: string): void => events.warn(message);
        await checkReinstall({
          markerFile: path.join(folder, INSTALL_MARKER),
          managedDir: this.managedDir(),
          identity: readInstallIdentity,
          wipe: async () => {
            const outcome = await wipeExtensionData({
              folder,
              secrets: undefined,
              storeFile: this.storeFile(),
              current: alive,
              log,
            });
            const line = reinstallMessage(outcome);
            if (line) events[line.level](line.message);
            return outcome;
          },
          log,
        });
        const shared = AksStore.getInstanceOrCreate<AksStore>();
        shared.loadExtension(this);
        const store = gateWrites(shared, writable, STORE_WRITERS);
        let controllerRef: AksController | undefined;
        let recovered = false;

        // Common.Credentials is newer than the 2.0.0 declaration; resolveCredentials falls back to safeStorage
        // without it.
        const hostCredentials = (Common as unknown as { Credentials?: { forExtension(ext: object): CredentialsLike } })
          .Credentials;
        const resolvedCredentials = await resolveCredentials({
          hostCredentials,
          extension: this,
          safeStorage,
          folder,
          platform: process.platform,
          onRecovered: () => {
            recovered = true;
            controllerRef?.update({ notice: RECOVERED_NOTICE });
          },
        });
        source = resolvedCredentials.source;
        const secrets = new SecretStore(resolvedCredentials.credentials);
        // The uninstall wipe uses the store itself, which must still clear after the seal.
        this.secrets = secrets;
        const liveSecrets = gateWrites(secrets, writable, SECRET_WRITERS, (writer) =>
          REFUSED_WHEN_SEALED.has(String(writer)) ? Promise.reject(new Error(STOPPING)) : Promise.resolve(undefined),
        );
        const helperPath = path.join(folder, "bin", HELPER_FILE);
        // The command every kubeconfig's exec runs, and the one the helper self-test runs.
        const execCommand = execCommandFor({
          execPath: process.execPath,
          appImage: process.env.APPIMAGE,
          appDir: process.env.APPDIR,
          isFile: (file) => {
            try {
              return statSync(file).isFile();
            } catch {
              return false;
            }
          },
          tmpDir: os.tmpdir(),
          platform: process.platform,
        });

        const available = await secrets.isAvailable().catch(() => false);
        // A keychain prompt can take long; once deactivated, nothing more is written (nonce, helper).
        if (!alive()) return;
        if (!available) {
          // No sign-in, no nonce, no server and no catalog: only the status, so the UI can explain why.
          const status: AksStatus = {
            storage: "unavailable",
            storageSource: source,
            helper: "checking",
            endpoint: "stopped",
            accounts: [],
            refreshing: false,
            signingIn: false,
          };
          await bind(createUnavailableHandlers(() => status, undefined, store, diagnostics));
          // A stopped activation copies no helper and reports nothing: the next instance owns both.
          if (!alive()) return;
          status.helper = await prepareHelper(helperPath, execCommand);
          if (alive()) ipc.broadcast(IPC.statusChanged, status);
          return;
        }

        // A nonce that cannot be read is replaced; the catalog apply below rewrites every kubeconfig with it.
        const loaded = await secrets.loadNonce();
        let nonce = loaded.nonce;
        let endpoint: string | undefined;

        const resolved = resolveClientId(store.clientId);
        // Host HTTP (C12) for ARM and Entra ID, so the user's proxy and CA settings apply.
        const fetch = hostFetch(Main.Util, globalThis.fetch);
        const auth = new AuthService({
          networkClient: createMsalNetworkClient(fetch),
          clientId: resolved.clientId,
          secrets: liveSecrets,
          openBrowser: openInBrowser,
          getOrder: () => store.accountOrder,
          setOrder: (ids) => store.setAccountOrder(ids),
        });
        const armClients = new Map<string, ArmClient>();
        const armFor = (accountId: string): ArmClient => {
          let arm = armClients.get(accountId);
          if (arm === undefined) {
            arm = new ArmClient({
              fetch,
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
          concurrency: clampConcurrency(store.concurrency),
          getInfo,
          setInfo: (key, info) => store.setInfo(key, info),
          getOverrides,
          log: (message) => events.warn(message),
        });
        const writer = new KubeconfigWriter(path.join(folder, "kubeconfigs"));
        const catalog = new AksCatalog({
          writer,
          exec: async () => {
            if ("error" in execCommand) throw new Error(execCommand.error);
            if (endpoint === undefined) throw new Error("Credential endpoint is not running");
            return { execPath: execCommand.command, helperPath, endpoint, nonce };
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
          initial: { storage: "available", storageSource: source, helper: "checking", endpoint: "stopped" },
          platform: process.platform,
          onClustersRemoved: async (keys) => {
            for (const key of keys) await broker.resetAdmin(key);
          },
        });
        controllerRef = controller;
        const broker = new CredentialBroker({
          auth,
          armFor,
          secrets: liveSecrets,
          getCluster,
          getOverrides,
          getInfo,
          onNeedsSignIn: (accountId, tenantId) => controller.markNeedsSignIn(accountId, tenantId),
          needsSignIn: (accountId, tenantId) => controller.needsSignIn(accountId, tenantId),
          checkReachable: createReachabilityCheck({ env: process.env }),
          log: (message) => events.warn(message),
        });
        await bind(
          createHandlers({
            controller,
            auth,
            discovery,
            broker,
            catalog,
            secrets: liveSecrets,
            store,
            setNonce: (next) => {
              nonce = next;
            },
            forgetAccount: (accountId) => armClients.delete(accountId),
            diagnostics,
          }),
        );
        this.services = { controller, broker, catalog, secrets };
        this.disposeStatus = controller.onChange((status) => ipc.broadcast(IPC.statusChanged, status));

        if (!alive()) return;
        controller.update({ helper: await prepareHelper(helperPath, execCommand) });

        let reassigned = false;
        const uid = process.getuid?.();
        const endpointBase =
          process.platform === "linux" && process.env.XDG_RUNTIME_DIR ? process.env.XDG_RUNTIME_DIR : os.tmpdir();
        try {
          const opened = await openEndpoint({
            platform: process.platform,
            base: endpointBase,
            uid,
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
                prepareDir:
                  process.platform === "win32" || uid === undefined ? undefined : (dir) => prepareEndpointDir(dir, uid),
                onError: () => controller.update({ endpoint: "failed", error: REOPEN_FAILED }),
                // Clears only the error the watchdog itself reported, not a refresh error shown meanwhile.
                onListen: () =>
                  controller.update(
                    controller.status().error === REOPEN_FAILED
                      ? { endpoint: "ok", error: undefined }
                      : { endpoint: "ok" },
                  ),
              }),
          });
          if (!alive()) {
            // Deactivated while starting: do not leave a credential server behind.
            await opened.server.stop();
            return;
          }
          // The catalog apply below rewrites the kubeconfigs with the new nonce's keys.
          const secured = await rotateIfReassigned(opened, nonce, () => liveSecrets.rotateNonce());
          if ("error" in secured) {
            // Fails closed: no server, no endpoint; the catalog apply fails as for any endpoint that did not start.
            events.warn(`[AKS-CONNECTOR]: ${secured.error}`);
            controller.update({ endpoint: "failed", error: secured.error });
          } else {
            this.server = secured.server;
            endpoint = secured.endpoint;
            nonce = secured.nonce;
            reassigned = opened.reassigned;
            controller.update({ endpoint: "ok" });
            if (process.platform !== "win32") {
              await sweepStaleEndpointDirs(endpointBase, path.dirname(secured.endpoint), uid);
            }
          }
        } catch (error) {
          events.warn(`[AKS-CONNECTOR]: the credential endpoint did not start: ${errorMessage(error)}`);
          controller.update({ endpoint: "failed", error: "Credential endpoint did not start" });
        }
        // The catalog apply below rewrites every kubeconfig with the current endpoint and nonce.
        const notices = [
          reassigned ? REASSIGNED_NOTICE : undefined,
          recovered ? RECOVERED_NOTICE : undefined,
          loaded.regenerated ? NONCE_NOTICE : undefined,
          resolved.invalid ? INVALID_CLIENT_ID_NOTICE : undefined,
        ].filter((n) => n !== undefined);
        if (notices.length > 0) controller.update({ notice: notices.join("; ") });

        if ("error" in execCommand) {
          // No kubeconfig may name a command in the temporary folder: remove those an earlier run wrote. Every apply
          // fails with the same error, which the status shows, so no cluster is published.
          events.warn(`[AKS-CONNECTOR]: ${execCommand.error}`);
          for (const { tenantId, clusterKey } of await writer.listKeys().catch(() => [])) {
            await writer.remove(tenantId, clusterKey).catch(() => undefined);
          }
          controller.update({ error: execCommand.error });
        }

        if (!alive()) return;
        this.addCatalogSource(CATALOG_SOURCE, catalog.entities);
        this.catalogAdded = true;

        await startCatalog({ alive, accounts: () => auth.accounts(), controller });
      },
    );
  }

  async onDeactivate(): Promise<void> {
    if (this.superseded) return;
    // Read before the drain: an activation that starts meanwhile (a reinstall) must end the uninstall check.
    const epoch = activationEpoch();
    let done: () => void = () => undefined;
    this.occupant.deactivation = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      await this.stopServing();
    } finally {
      // Settles before the host's disposers run, which follow this return.
      done();
    }
    // The host removes the IPC handlers with its disposers right after this. Kubeconfig files stay, so connected
    // clusters survive a reload; only an uninstall removes them.
    this.watchForUninstall(epoch);
  }

  /**
   * Stops everything this instance runs: its handlers answer nothing more and the catalog source goes at once, then
   * the services stop and drain within `DRAIN_MS`. On deactivation, and when a newer instance takes over from this one.
   */
  private async stopServing(): Promise<void> {
    this.active = false;
    this.disposeStatus?.();
    this.disposeStatus = undefined;
    if (this.catalogAdded) this.removeCatalogSource(CATALOG_SOURCE);
    this.catalogAdded = false;
    try {
      await deactivateServices({
        activation: this.activation,
        take: () => {
          const taken = { services: this.services, server: this.server };
          this.services = undefined;
          this.server = undefined;
          return taken;
        },
        deadlineMs: DRAIN_MS,
        log: (message) => events.warn(message),
      });
    } finally {
      // What still runs after the drain (a browser sign-in completing late, say) writes nothing any more.
      this.seal?.();
    }
  }

  /** `<userData>/extensions/<name>`, which an uninstall deletes; undefined for an install from a folder. */
  private managedDir(): string | undefined {
    return managedInstallDirectory(bundleDir(), path.join(app.getPath("userData"), "extensions"));
  }

  /** `<userData>/extension-store/<storeName>/aks-connector-store.json`, where the host keeps the store (2.0.0). */
  private storeFile(): string {
    return path.join(app.getPath("userData"), "extension-store", this.storeName, `${STORE_CONFIG_NAME}.json`);
  }

  /** Wipes what the extension created, once; the singleton store is left alone, its next load reads no file. */
  private wipeAfterUninstall(current: () => boolean): Promise<void> {
    this.wiping ??= wipeExtensionData({
      folder: this.folder,
      secrets: this.secrets,
      storeFile: this.storeFile(),
      current,
      log: (message) => events.warn(message),
    }).then((outcome) => {
      if (outcome === "done") events.info(`${LOG}: the extension was uninstalled; ${WIPED}`);
      else if (outcome === "failed") events.warn(`${LOG}: the extension was uninstalled; ${NOT_WIPED}`);
      else events.info(`${LOG}: uninstall cleanup stopped: the extension was installed again`);
    });
    return this.wiping;
  }

  /**
   * Not awaited: checks, until the extension is activated again, whether this deactivation was (or is followed by) an
   * uninstall, and if so wipes what the extension created. Nothing to check for an install registered in place, which
   * an uninstall does not delete.
   */
  private watchForUninstall(epoch: number): void {
    const dir = this.managedDir();
    if (dir === undefined) return;
    void watchForUninstall({
      installed: installPresence(dir),
      current: () => activationEpoch() === epoch,
      wipe: () => this.wipeAfterUninstall(() => activationEpoch() === epoch),
      now: Date.now,
      sleep: unrefSleep,
      intervalMs: UNINSTALL_CHECK_MS,
      windowMs: UNINSTALL_WINDOW_MS,
      slowIntervalMs: UNINSTALL_IDLE_CHECK_MS,
    });
  }
}
