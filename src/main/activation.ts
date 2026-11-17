import { errorMessage } from "./controller";
import { type AksHandlers, bindHandlers, createUnavailableHandlers, type Handle } from "./handlers";

import type { AksStatus } from "../common/ipc";

export interface GuardDeps {
  handle: Handle;
  broadcast: (status: AksStatus) => void;
  log: (message: string) => void;
  /** Where secrets live, when setup got that far. */
  source?: () => AksStatus["storageSource"];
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
  const bind = (handlers: AksHandlers): void => {
    bindHandlers(deps.handle, handlers);
    bound = true;
  };
  try {
    await setup(bind);
  } catch (error) {
    deps.log(`[AKS-CONNECTOR]: activation failed: ${errorMessage(error)}`);
    if (bound) return;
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
