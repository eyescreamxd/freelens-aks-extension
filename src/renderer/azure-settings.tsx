import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { IPC } from "../common/ipc";
import {
  type AksCluster,
  type AuthMode,
  authLabel,
  availableModes,
  type ClusterInfo,
  type ClusterOverrides,
  type ServerKind,
  selectAccount,
  selectAuthMode,
  selectServerKind,
} from "../common/model";
import { AccessBanner, EventsPanel } from "./diagnostics";
import { useCall, useStatus } from "./hooks";
import { errorStyle, mutedStyle, rowStyle, warningStyle } from "./ui";

import type { AksClient } from "./client";

const { Button, Notifications } = Renderer.Component;

/** The part of `AksStore` the tab reads; mobx tracks the reads, so the tab follows refreshes. */
export interface ClusterStore {
  readonly clusters: Record<string, AksCluster>;
  readonly overrides: Record<string, ClusterOverrides>;
  readonly clusterInfo: Record<string, ClusterInfo>;
}

const MODE_LABEL: Record<AuthMode, string> = { entra: "Entra ID", admin: "Admin" };
const SERVER_LABEL: Record<ServerKind, string> = { public: "Public", private: "Private" };
const RECONNECT_NOTE = "Takes effect after reconnect";

function Switch<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T | undefined;
  options: Array<{ value: T; text: string }>;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  // A connected cluster keeps the credential it has until it reconnects; the kubeconfig does not change for a mode or
  // account switch, so the note sits outside the label and does not become part of the select's name.
  return (
    <div style={rowStyle}>
      <label style={rowStyle}>
        <span>{label}</span>
        <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as T)}>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.text}
            </option>
          ))}
        </select>
      </label>
      <span style={mutedStyle}>{RECONNECT_NOTE}</span>
    </div>
  );
}

function Fact({ name, children }: { name: string; children: string }) {
  return (
    <tr>
      <th scope="row" style={{ textAlign: "left", paddingRight: 16, ...mutedStyle }}>
        {name}
      </th>
      <td>{children}</td>
    </tr>
  );
}

export const AzureSettingsView = observer(function AzureSettingsView({
  entity,
  client,
  store,
}: {
  entity: { getId(): string };
  client: AksClient;
  store: ClusterStore;
}) {
  const key = entity.getId();
  const { status } = useStatus(client);
  const { call, busy, error } = useCall(client);

  const cluster = Object.hasOwn(store.clusters, key) ? store.clusters[key] : undefined;
  if (cluster === undefined) {
    return <p>This cluster is not in the last discovered list. Refresh the accounts in Preferences.</p>;
  }

  const overrides: ClusterOverrides | undefined = Object.hasOwn(store.overrides, key)
    ? store.overrides[key]
    : undefined;
  const info: ClusterInfo | undefined = Object.hasOwn(store.clusterInfo, key) ? store.clusterInfo[key] : undefined;

  const modes = availableModes(cluster);
  const mode = selectAuthMode(cluster, overrides);
  const server = selectServerKind(cluster, overrides);
  const accountId = selectAccount(cluster, overrides);
  const usernameOf = (id: string | undefined): string | undefined =>
    status?.accounts.find((a) => a.accountId === id)?.username;
  const servers: ServerKind[] = [];
  if (cluster.fqdn) servers.push("public");
  if (cluster.privateFqdn) servers.push("private");

  // A stored account that no longer sees the cluster would make main refuse the whole change: leave it out.
  const { accountId: storedAccount, ...rest } = overrides ?? {};
  const kept: ClusterOverrides =
    storedAccount !== undefined && cluster.accountIds.includes(storedAccount)
      ? { ...rest, accountId: storedAccount }
      : rest;
  const setOverrides = (patch: ClusterOverrides) => void call(IPC.setOverrides, key, { ...kept, ...patch });

  const resetAdmin = async () => {
    const result = await call<string>(IPC.resetAdmin, key);
    if (result.ok) Notifications.ok(result.value);
    else Notifications.error(result.error);
  };

  const unavailable = info === undefined || info.error !== undefined || Object.keys(info.endpoints).length === 0;

  return (
    <div>
      <table>
        <tbody>
          <Fact name="Account">{usernameOf(accountId) ?? "unknown"}</Fact>
          <Fact name="Tenant">{`${cluster.tenantName} (${cluster.tenantId})`}</Fact>
          <Fact name="Subscription">{`${cluster.subscriptionName} (${cluster.subscriptionId})`}</Fact>
          <Fact name="Resource group">{cluster.resourceGroup}</Fact>
          <Fact name="Region">{cluster.location}</Fact>
          <Fact name="Kubernetes version">{cluster.kubernetesVersion}</Fact>
          <Fact name="Power state">{cluster.powerState}</Fact>
          <Fact name="Private cluster">{cluster.privateCluster ? "Yes" : "No"}</Fact>
          <Fact name="API server reachable from">
            {cluster.ipRestricted === true ? "Allowed IP addresses only" : "Any address"}
          </Fact>
          <Fact name="Sign-in">{authLabel(cluster, overrides)}</Fact>
        </tbody>
      </table>

      {modes.length === 0 && (
        <p style={warningStyle}>
          No sign-in mode is available: the cluster has no managed Entra ID integration and local accounts are disabled.
        </p>
      )}
      {unavailable && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, margin: "12px 0" }}>
          <AccessBanner error={info?.error} />
          <EventsPanel client={client} filter={cluster.name} />
        </div>
      )}
      {error !== undefined && <p style={errorStyle}>{error}</p>}

      {modes.length > 1 && (
        <Switch
          label="Entra ID / Admin"
          value={mode}
          disabled={busy}
          options={modes.map((m) => ({ value: m, text: MODE_LABEL[m] }))}
          onChange={(value) => setOverrides({ mode: value })}
        />
      )}
      {servers.length > 1 && (
        <Switch
          label="Public / Private API server"
          value={server}
          disabled={busy}
          options={servers.map((s) => ({ value: s, text: SERVER_LABEL[s] }))}
          onChange={(value) => setOverrides({ server: value })}
        />
      )}
      {cluster.accountIds.length > 1 && (
        <Switch
          label="Account"
          value={accountId}
          disabled={busy}
          options={cluster.accountIds.map((id) => ({ value: id, text: usernameOf(id) ?? id }))}
          onChange={(value) => setOverrides({ accountId: value })}
        />
      )}

      <div style={rowStyle}>
        <Button label="Refresh cluster config" disabled={busy} onClick={() => void call(IPC.refreshCluster, key)} />
        {/* Like the cluster menu: only when admin is the mode in use, where a cached admin credential matters. */}
        {mode === "admin" && (
          <Button label="Reset admin credentials" disabled={busy} onClick={() => void resetAdmin()} />
        )}
      </div>
    </div>
  );
});
