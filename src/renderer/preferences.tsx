import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { type AksStatus, IPC } from "../common/ipc";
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
import {
  bannerStyle,
  cardStyle,
  chipStyle,
  errorStyle,
  mutedStyle,
  rowStyle,
  stackStyle,
  titleStyle,
  warningStyle,
} from "./ui";

import type { AksClient } from "./client";

const { Button, Icon, Input, Spinner } = Renderer.Component;

/** The renderer only reads the settings: main stores them, and the host syncs them back. */
export interface SettingsStore {
  readonly clientId: string;
  readonly concurrency: number;
}

const STORAGE_LABEL = {
  host: "Secrets are kept in Freelens credentials",
  safeStorage: "Secrets are kept in the OS keychain (Electron safeStorage)",
} as const;

const SIGN_IN_REQUIRED = "Sign-in required";

/** Pushes what follows it in a flex row to the right end. */
const spacer = <span style={{ flex: 1 }} />;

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
    <li style={{ padding: "6px 0", borderTop: "1px solid var(--borderFaintColor)" }}>
      <div style={rowStyle}>
        <Icon material="domain" small style={{ color: "var(--textColorSecondary)" }} />
        <span>{tenant.displayName}</span>
        {spacer}
        {tenant.state === "needs-sign-in" && (
          <>
            <span style={chipStyle("var(--colorWarning)")}>{SIGN_IN_REQUIRED}</span>
            <Button
              label="Sign in to tenant"
              outlined
              disabled={disabled}
              onClick={() => onSignIn(account.accountId, tenant.tenantId)}
            />
          </>
        )}
      </div>
      {/* An error can accompany a tenant that is otherwise ok, e.g. a partial listing. */}
      {tenant.error !== undefined && <div style={{ ...errorStyle, marginLeft: 28 }}>{tenant.error}</div>}
    </li>
  );
}

function AccountState({ account }: { account: DiscoveryAccount }) {
  if (account.listing === true) {
    return (
      <span style={{ ...rowStyle, ...mutedStyle }}>
        <Spinner singleColor />
        Listing tenants and clusters…
      </span>
    );
  }
  if (account.state === "needs-sign-in")
    return <span style={chipStyle("var(--colorWarning)")}>{SIGN_IN_REQUIRED}</span>;
  if (account.state === "error") return <span style={chipStyle("var(--colorError)")}>Error</span>;
  return null;
}

function AccountCard({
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
  const tenants = account.tenants.length;
  return (
    <li style={cardStyle}>
      <div style={{ ...rowStyle, flexWrap: "nowrap" }}>
        <Icon material="account_circle" style={{ color: "var(--textColorSecondary)" }} />
        <div style={{ minWidth: 0 }}>
          <div style={titleStyle}>{account.username}</div>
          {account.listing !== true && (
            <div style={mutedStyle}>{tenants === 1 ? "1 tenant" : `${tenants} tenants`}</div>
          )}
        </div>
        {spacer}
        <AccountState account={account} />
        <Button label="Sign out" outlined disabled={disabled} onClick={() => onSignOut(account.accountId)} />
      </div>
      {account.error !== undefined && <div style={{ ...errorStyle, marginTop: 8 }}>{account.error}</div>}
      {tenants > 0 && (
        <ul style={{ listStyle: "none", margin: "10px 0 0", padding: 0 }}>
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
      )}
    </li>
  );
}

/** A setting edited as text and saved through main; Save is enabled for a valid value that differs from the store. */
function SettingField({
  label,
  value,
  placeholder,
  error,
  unchanged,
  type,
  onChange,
  onSave,
}: {
  label: string;
  value: string;
  placeholder?: string;
  error: string | undefined;
  unchanged: boolean;
  type?: "number";
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  return (
    <div style={stackStyle}>
      <div style={{ ...rowStyle, flexWrap: "nowrap" }}>
        <div style={{ flex: 1, maxWidth: type === "number" ? 120 : 420 }}>
          <Input
            aria-label={label}
            theme="round-black"
            type={type}
            min={type === "number" ? 1 : undefined}
            max={type === "number" ? MAX_CONCURRENCY : undefined}
            value={value}
            placeholder={placeholder}
            onChange={onChange}
          />
        </div>
        <Button label="Save" primary disabled={error !== undefined || unchanged} onClick={onSave} />
      </div>
      {error !== undefined && <div style={errorStyle}>{error}</div>}
    </div>
  );
}

/**
 * Shows the stored client ID until the user edits it, so a value the store syncs in later is not hidden. A saved value
 * stays as the draft, so the field does not show the old value until the synced store catches up.
 */
export const ClientIdPreference = observer(function ClientIdPreference({
  client,
  store,
}: {
  client: AksClient;
  store: SettingsStore;
}) {
  const { call, error: callError } = useCall(client);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const value = draft ?? store.clientId;
  const effective = value.trim() === "" ? AZURE_CLI_CLIENT_ID : value.trim();
  const invalid = isValidClientId(effective) ? undefined : `Client ID must be a GUID, e.g. ${AZURE_CLI_CLIENT_ID}`;
  return (
    <SettingField
      label="Client ID"
      value={value}
      placeholder={AZURE_CLI_CLIENT_ID}
      error={invalid ?? callError}
      unchanged={effective === store.clientId}
      onChange={setDraft}
      onSave={() => {
        void call(IPC.setClientId, effective).then((result) => {
          if (result.ok) setDraft(effective);
        });
      }}
    />
  );
});

/** The number of parallel credential calls of a refresh, edited like the client ID. */
export const ConcurrencyPreference = observer(function ConcurrencyPreference({
  client,
  store,
}: {
  client: AksClient;
  store: SettingsStore;
}) {
  const { call, error: callError } = useCall(client);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const value = draft ?? String(store.concurrency);
  const parsed = Number(value.trim());
  const valid = value.trim() !== "" && isValidConcurrency(parsed);
  return (
    <SettingField
      label="Parallel credential calls"
      type="number"
      value={value}
      error={valid ? callError : `Must be a whole number from 1 to ${MAX_CONCURRENCY}`}
      unchanged={parsed === store.concurrency}
      onChange={setDraft}
      onSave={() => {
        void call(IPC.setConcurrency, parsed).then((result) => {
          if (result.ok) setDraft(String(parsed));
        });
      }}
    />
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

/** A sign-in waiting for the browser: what to do, and how to stop it, since it blocks Add account until it ends. */
function SignInBanner({ onCancel }: { onCancel: () => void }) {
  return (
    <div role="status" style={bannerStyle("var(--colorInfo)")}>
      <Spinner singleColor />
      <div style={{ minWidth: 0 }}>
        <div style={titleStyle}>Waiting for the sign-in in your browser</div>
        <div style={mutedStyle}>
          Finish it in the browser tab that opened. Opened in the wrong browser? Copy its address to the right browser,
          or cancel and try again.
        </div>
      </div>
      {spacer}
      <Button label="Cancel sign-in" onClick={onCancel} />
    </div>
  );
}

/** The time of the last refresh in the user's locale; the stored value as it is when it is not a date. */
function formatTime(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString();
}

export const AccountsPreference = observer(function AccountsPreference({ client }: { client: AksClient }) {
  const { status, error: statusError } = useStatus(client);
  const { call, error: callError } = useCall(client);

  if (status === undefined) {
    return statusError === undefined ? <Spinner /> : <p style={errorStyle}>{statusError}</p>;
  }

  const disabled = status.storage === "unavailable" || status.signingIn;

  return (
    <div style={stackStyle}>
      <StatusWarnings status={status} />
      {callError !== undefined && <p style={errorStyle}>{callError}</p>}
      {status.signingIn && <SignInBanner onCancel={() => void call(IPC.cancelSignIn)} />}

      {status.accounts.length === 0 ? (
        <p style={mutedStyle}>No accounts yet.</p>
      ) : (
        <ul style={{ ...stackStyle, listStyle: "none", margin: 0, padding: 0 }}>
          {status.accounts.map((account) => (
            <AccountCard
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
          waiting={status.refreshing}
          disabled={status.storage === "unavailable" || status.refreshing}
          onClick={() => void call(IPC.refresh)}
        />
        {status.refreshing && <span style={mutedStyle}>Refreshing…</span>}
        {spacer}
        {status.lastRefresh !== undefined && (
          <span style={mutedStyle}>Last refresh: {formatTime(status.lastRefresh)}</span>
        )}
      </div>

      {status.storage === "available" && status.storageSource !== undefined && (
        <span style={{ ...rowStyle, ...mutedStyle }}>
          <Icon material="lock" smallest />
          {STORAGE_LABEL[status.storageSource]}
        </span>
      )}
    </div>
  );
});
