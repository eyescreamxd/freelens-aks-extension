import { errorMessage } from "./controller";
import { type AksHandlers, bindHandlers, createUnavailableHandlers, type Handle } from "./handlers";

import type { AksStatus } from "../common/ipc";
import type { AccountInfo } from "./auth";
import type { CredentialBroker } from "./broker";
import type { AksCatalog } from "./catalog";
import type { AksController } from "./controller";
import type { SecretStore } from "./secret-store";

export interface GuardDeps {
  handle: Handle;
  broadcast: (status: AksStatus) => void;
  log: (message: string) => void;
  /** Where secrets live, when setup got that far. */
  source?: () => AksStatus["storageSource"];
  /** False once this activation was deactivated: the host has disposed of its IPC, so nothing is bound any more. */
  isActive?: () => boolean;
}

/** Thrown by `bind` after a deactivation, so the rest of a late setup does not run. */
class DeactivatedError extends Error {
  constructor() {
    super("Deactivated during activation");
  }
}

/**
 * Runs the activation `setup` so that the IPC handlers always end up registered. `setup` binds its handlers through
 * `bind` once they exist; when it throws before that (a credential store that cannot be read, say), status-only
 * handlers carrying the error are bound instead, so the Preferences tab can say what went wrong rather than finding
 * no handler at all. An error after binding is only logged: the bound handlers report state on their own.
 */
export async function guardActivation(
  deps: GuardDeps,
  setup: (bind: (handlers: AksHandlers) => void) => Promise<void>,
): Promise<void> {
  let bound = false;
  const isActive = deps.isActive ?? (() => true);
  const bind = (handlers: AksHandlers): void => {
    if (!isActive()) throw new DeactivatedError();
    bindHandlers(deps.handle, handlers);
    bound = true;
  };
  try {
    await setup(bind);
  } catch (error) {
    if (error instanceof DeactivatedError) return;
    deps.log(`[AKS-CONNECTOR]: activation failed: ${errorMessage(error)}`);
    if (bound || !isActive()) return;
    const message = `The AKS connector could not start: ${errorMessage(error)}`;
    const status: AksStatus = {
      storage: "unavailable",
      storageSource: deps.source?.(),
      helper: "failed",
      endpoint: "stopped",
      accounts: [],
      refreshing: false,
      signingIn: false,
      error: message,
    };
    bindHandlers(
      deps.handle,
      createUnavailableHandlers(() => status, message),
    );
    deps.broadcast(status);
  }
}

/** Waits for every promise to settle, at most `ms`; true when all settled in time. */
export async function settleWithin(promises: Array<Promise<unknown>>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([Promise.allSettled(promises).then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** What deactivation stops and waits for. */
export interface StoppableServices {
  controller: Pick<AksController, "dispose" | "exclusive">;
  broker: Pick<CredentialBroker, "invalidateAll">;
  catalog: Pick<AksCatalog, "drain">;
  secrets: Pick<SecretStore, "drain">;
}

export interface DeactivateDeps {
  /** The activation in flight, if any: what it starts is only known once it settles. */
  activation: Promise<void> | undefined;
  /** Hands over (and forgets) what the activation started. */
  take: () => { services?: StoppableServices; server?: { stop(): Promise<void> } };
  /** One deadline for the whole sequence; a step that misses it is abandoned with a warning. */
  deadlineMs: number;
  log: (message: string) => void;
}

/**
 * Stops the services of one activation within one deadline: waits for the activation, stops refreshes and admin
 * writes, closes the credential server, then lets the catalog and secret queues drain, so the next instance (with
 * its own queues) does not interleave with this one.
 */
export async function deactivateServices(deps: DeactivateDeps): Promise<void> {
  const deadline = Date.now() + deps.deadlineMs;
  const left = (): number => Math.max(0, deadline - Date.now());
  let inTime = true;
  if (deps.activation) inTime = await settleWithin([deps.activation], left());
  const { services, server } = deps.take();
  services?.controller.dispose();
  services?.broker.invalidateAll();
  // A connection that never ends keeps close() pending; the deadline bounds it.
  if (server) inTime = (await settleWithin([server.stop()], left())) && inTime;
  if (services) {
    inTime =
      (await settleWithin(
        [services.controller.exclusive(async () => undefined), services.catalog.drain(), services.secrets.drain()],
        left(),
      )) && inTime;
  }
  if (!inTime) deps.log("[AKS-CONNECTOR]: background work did not finish before deactivation");
}

export interface StartCatalogDeps {
  /** False once this activation was deactivated. */
  alive: () => boolean;
  accounts: () => Promise<AccountInfo[]>;
  controller: Pick<AksController, "seedAccounts" | "forgetClusters" | "applyAll" | "refresh" | "update">;
}

/**
 * The last step of activation: shows the signed-in accounts and the stored clusters, then starts a refresh without
 * waiting for it. Reading the accounts may wait for a keychain prompt; a deactivation meanwhile ends it there.
 */
export async function startCatalog(deps: StartCatalogDeps): Promise<void> {
  const { controller } = deps;
  try {
    const accounts = await deps.accounts();
    if (!deps.alive()) return;
    controller.seedAccounts(accounts);
    if (accounts.length === 0) {
      await controller.forgetClusters();
      return;
    }
    await controller.applyAll();
    // Not awaited: activation does not wait for ARM. Failures land in the status.
    void controller.refresh().catch(() => undefined);
  } catch (error) {
    controller.update({ error: errorMessage(error) });
  }
}
