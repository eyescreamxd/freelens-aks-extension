import type { AksStatus } from "../common/ipc";

/**
 * Returns a status handler that calls `notify` once each time an account or tenant newly needs a sign-in; a
 * condition that stays does not repeat on every broadcast, and one that clears and returns notifies again.
 */
export function createSignInNotifier(notify: (message: string) => void): (status: AksStatus) => void {
  let known = new Set<string>();
  return (status) => {
    const current = new Set<string>();
    for (const account of status.accounts) {
      if (account.state === "needs-sign-in") current.add(account.accountId);
      for (const tenant of account.tenants) {
        if (tenant.state === "needs-sign-in") current.add(`${account.accountId}/${tenant.tenantId}`);
      }
    }
    const fresh = [...current].some((id) => !known.has(id));
    known = current;
    if (fresh) notify("Sign in to Azure again");
  };
}

export const HELPER_FAILED = "Credential helper could not start (ELECTRON_RUN_AS_NODE). Clusters cannot connect.";
export const ENDPOINT_FAILED = "Local credential endpoint failed to start. Clusters cannot connect.";

/**
 * Returns a status handler that calls `notify` once each time the exec helper or the credential endpoint newly fails,
 * so a failure is seen without opening Preferences; one that stays does not repeat, one that clears and returns does.
 */
export function createProblemNotifier(notify: (message: string) => void): (status: AksStatus) => void {
  let helperFailed = false;
  let endpointFailed = false;
  return (status) => {
    const helperNow = status.helper === "failed";
    const endpointNow = status.endpoint === "failed";
    if (helperNow && !helperFailed) notify(HELPER_FAILED);
    if (endpointNow && !endpointFailed) notify(ENDPOINT_FAILED);
    helperFailed = helperNow;
    endpointFailed = endpointNow;
  };
}
