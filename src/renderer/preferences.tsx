import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { type AksStatus, IPC, type IpcResult } from "../common/ipc";
import {
  AZURE_CLI_CLIENT_ID,
  type DiscoveryAccount,
  isValidClientId,
  isValidConcurrency,
  MAX_CONCURRENCY,
  type TenantStatus,
} from "../common/model";
import { useCall, useStatus } from "./hooks";
import { ENDPOINT_FAILED, HELPER_FAILED } from "./notify";
import { errorStyle, mutedStyle, rowStyle, warningStyle } from "./ui";

import type { AksClient } from "./client";

const { Button } = Renderer.Component;

/** The renderer only reads the settings: main stores them, and the host syncs them back. */
export interface SettingsStore {
  readonly clientId: string;
  readonly concurrency: number;
}

const STORAGE_LABEL = {
  host: "Secured by: Freelens credentials",
  safeStorage: "Secured by: OS keychain via Electron safeStorage",
} as const;

function TenantRow({
  account,
  tenant,
  disabled,
  onSignIn,
}: {
  account: DiscoveryAccount;
  tenant: TenantStatus;
  disabled: boolean;
  onSignIn: (accountId: string, tenantId: string) => void;
}) {
  return (
    <li>
      <span style={rowStyle}>
        <span>{tenant.displayName}</span>
        {tenant.state === "needs-sign-in" && (
          <Button
            label="Sign in to tenant"
            disabled={disabled}
            onClick={() => onSignIn(account.accountId, tenant.tenantId)}
          />
        )}
      </span>
      {/* An error can accompany a tenant that is otherwise ok, e.g. a partial listing. */}
      {tenant.error !== undefined && <div style={errorStyle}>{tenant.error}</div>}
    </li>
  );
}

function AccountRow({
  account,
  disabled,
  onSignOut,
  onSignInTenant,
}: {
  account: DiscoveryAccount;
  disabled: boolean;
  onSignOut: (accountId: string) => void;
  onSignInTenant: (accountId: string, tenantId: string) => void;
}) {
  return (
    <li>
      <div style={rowStyle}>
        <strong>{account.username}</strong>
        {account.state === "needs-sign-in" && <span style={warningStyle}>Sign-in required</span>}
        {account.state === "error" && <span style={errorStyle}>Error</span>}
        {account.listing === true && <span style={mutedStyle}>Listing tenants and clusters…</span>}
        <Button label="Sign out" disabled={disabled} onClick={() => onSignOut(account.accountId)} />
      </div>
      {account.error !== undefined && <div style={errorStyle}>{account.error}</div>}
      <ul>
        {account.tenants.map((tenant) => (
          <TenantRow
            key={tenant.tenantId}
            account={account}
            tenant={tenant}
            disabled={disabled}
            onSignIn={onSignInTenant}
          />
        ))}
      </ul>
    </li>
  );
}

/**
 * Shows the stored client ID until the user edits it, so a value the store syncs in later is not hidden. A saved value
 * stays as the draft, so the field does not show the old value until the synced store catches up.
 */
const ClientIdField = observer(function ClientIdField({
  store,
  save,
}: {
  store: SettingsStore;
  save: (clientId: string) => Promise<IpcResult>;
}) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const value = draft ?? store.clientId;
  const effective = value.trim() === "" ? AZURE_CLI_CLIENT_ID : value.trim();
  const valid = isValidClientId(effective);
  return (
    <div>
      <h4>Client ID</h4>
      <div style={rowStyle}>
        <input
          aria-label="Client ID"
          size={40}
          value={value}
          placeholder={AZURE_CLI_CLIENT_ID}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          label="Save"
          disabled={!valid || effective === store.clientId}
          onClick={() => {
            void save(effective).then((result) => {
              if (result.ok) setDraft(effective);
            });
          }}
        />
      </div>
      {!valid && <div style={errorStyle}>Client ID must be a GUID, e.g. {AZURE_CLI_CLIENT_ID}</div>}
      <div style={mutedStyle}>
        Application (public client) ID used to sign in. Defaults to Azure CLI. Takes effect after Freelens restarts.
      </div>
    </div>
  );
});

/** The number of parallel credential calls of a refresh, edited like the client ID. */
const ConcurrencyField = observer(function ConcurrencyField({
  store,
  save,
}: {
  store: SettingsStore;
  save: (concurrency: number) => Promise<IpcResult>;
}) {
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const value = draft ?? String(store.concurrency);
  const parsed = Number(value.trim());
  const valid = value.trim() !== "" && isValidConcurrency(parsed);
  return (
    <div>
      <h4>Parallel credential calls</h4>
      <div style={rowStyle}>
        <input
          aria-label="Parallel credential calls"
          type="number"
          min={1}
          max={MAX_CONCURRENCY}
          step={1}
          size={4}
          value={value}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          label="Save"
          disabled={!valid || parsed === store.concurrency}
          onClick={() => {
            void save(parsed).then((result) => {
              if (result.ok) setDraft(String(parsed));
            });
          }}
        />
      </div>
      {!valid && <div style={errorStyle}>Must be a whole number from 1 to {MAX_CONCURRENCY}</div>}
      <div style={mutedStyle}>
        How many clusters a refresh fetches the configuration of at once. Takes effect after Freelens restarts.
      </div>
    </div>
  );
});

function StatusWarnings({ status }: { status: AksStatus }) {
  return (
    <>
      {status.storage === "unavailable" && (
        <p style={warningStyle}>
          Secure storage is unavailable, so sign-in is disabled. On Linux, start Freelens with
          --password-store=gnome-libsecret (or kwallet5/kwallet6) and make sure a keyring is running.
        </p>
      )}
      {status.helper === "failed" && <p style={warningStyle}>{HELPER_FAILED}</p>}
      {status.endpoint === "failed" && <p style={warningStyle}>{ENDPOINT_FAILED}</p>}
      {status.notice !== undefined && <p style={mutedStyle}>{status.notice}</p>}
      {status.error !== undefined && <p style={errorStyle}>{status.error}</p>}
    </>
  );
}

export const PreferencesView = observer(function PreferencesView({
  client,
  store,
}: {
  client: AksClient;
  store: SettingsStore;
}) {
  const { status, error: statusError } = useStatus(client);
  const { call, error: callError } = useCall(client);

  if (status === undefined) {
    return statusError === undefined ? <p>Loading…</p> : <p style={errorStyle}>{statusError}</p>;
  }

  const disabled = status.storage === "unavailable" || status.signingIn;

  return (
    <div>
      <StatusWarnings status={status} />
      {status.storage === "available" && status.storageSource !== undefined && (
        <div style={mutedStyle}>{STORAGE_LABEL[status.storageSource]}</div>
      )}
      {callError !== undefined && <p style={errorStyle}>{callError}</p>}
      {status.signingIn && <p>Signing in… complete the sign-in in your browser</p>}

      <h4>Accounts</h4>
      {status.accounts.length === 0 ? (
        <p style={mutedStyle}>No accounts yet.</p>
      ) : (
        <ul>
          {status.accounts.map((account) => (
            <AccountRow
              key={account.accountId}
              account={account}
              disabled={disabled}
              onSignOut={(accountId) => void call(IPC.signOut, accountId)}
              onSignInTenant={(accountId, tenantId) => void call(IPC.signInTenant, accountId, tenantId)}
            />
          ))}
        </ul>
      )}

      <div style={rowStyle}>
        {status.storage === "available" && (
          <Button label="Add account" primary disabled={status.signingIn} onClick={() => void call(IPC.addAccount)} />
        )}
        <Button
          label="Refresh"
          disabled={status.storage === "unavailable" || status.refreshing}
          onClick={() => void call(IPC.refresh)}
        />
        {status.refreshing && <span style={mutedStyle}>Refreshing…</span>}
        {status.lastRefresh !== undefined && <span style={mutedStyle}>Last refresh: {status.lastRefresh}</span>}
      </div>

      <ClientIdField store={store} save={(clientId) => call(IPC.setClientId, clientId)} />
      <ConcurrencyField store={store} save={(concurrency) => call(IPC.setConcurrency, concurrency)} />
    </div>
  );
});
