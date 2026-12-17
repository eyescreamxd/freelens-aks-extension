// @vitest-environment jsdom
import { Renderer } from "@freelensapp/extensions";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { fakeClient } from "../../test/fake-client";
import { type AksStatus, IPC } from "../common/ipc";
import { AzureSettingsView, type ClusterStore } from "./azure-settings";

import type { AksCluster, ClusterInfo, ClusterOverrides } from "../common/model";

const base: AksCluster = {
  key: "k1",
  resourceId: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
  name: "c",
  tenantId: "tenant-1",
  tenantName: "Contoso",
  subscriptionId: "sub-1",
  subscriptionName: "Prod",
  resourceGroup: "rg-main",
  location: "westeurope",
  kubernetesVersion: "1.30.4",
  powerState: "Running",
  aadManaged: true,
  aadLegacy: false,
  azureRbac: false,
  localAccountsDisabled: true,
  privateCluster: false,
  fqdn: "c.hcp.westeurope.azmk8s.io",
  accountIds: ["a1"],
};

const goodInfo: ClusterInfo = {
  endpoints: { public: { server: "https://c:443", certificateAuthorityData: "ca" } },
};

const status: AksStatus = {
  storage: "available",
  helper: "ok",
  endpoint: "ok",
  refreshing: false,
  signingIn: false,
  accounts: [
    { accountId: "a1", username: "one@example.com", state: "ok", tenants: [] },
    { accountId: "a2", username: "two@example.com", state: "ok", tenants: [] },
  ],
};

function setup(cluster: Partial<AksCluster>, opts: { info?: ClusterInfo; overrides?: ClusterOverrides } = {}) {
  const c = { ...base, ...cluster };
  const store: ClusterStore = {
    clusters: { k1: c },
    overrides: opts.overrides ? { k1: opts.overrides } : {},
    clusterInfo: { k1: opts.info ?? goodInfo },
  };
  const fake = fakeClient({ [IPC.status]: { ok: true, value: status } });
  render(<AzureSettingsView entity={{ getId: () => "k1" }} client={fake.client} store={store} />);
  return fake;
}

describe("AzureSettingsView", () => {
  it("shows the cluster facts and the account UPN", async () => {
    setup({});
    expect(await screen.findByText("one@example.com")).toBeTruthy();
    for (const text of ["Contoso (tenant-1)", "Prod (sub-1)", "rg-main", "westeurope", "1.30.4", "Running"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
  });

  it("has no switches for a cluster with a single option each", async () => {
    setup({});
    await screen.findByText("one@example.com");
    expect(screen.queryByLabelText("Entra ID / Admin")).toBeNull();
    expect(screen.queryByLabelText("Public / Private API server")).toBeNull();
    expect(screen.queryByLabelText("Account")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset admin credentials" })).toBeNull();
  });

  it("switches the mode when two are available", async () => {
    const { client } = setup({ localAccountsDisabled: false });
    const select = await screen.findByLabelText("Entra ID / Admin");
    fireEvent.change(select, { target: { value: "admin" } });
    expect(client.invoke).toHaveBeenCalledWith(IPC.setOverrides, "k1", { mode: "admin" });
  });

  it("switches the API server and keeps other overrides", async () => {
    const { client } = setup({ privateFqdn: "c.privatelink.westeurope.azmk8s.io" }, { overrides: { mode: "entra" } });
    const select = await screen.findByLabelText("Public / Private API server");
    fireEvent.change(select, { target: { value: "private" } });
    expect(client.invoke).toHaveBeenCalledWith(IPC.setOverrides, "k1", { mode: "entra", server: "private" });
  });

  it("offers an account choice by UPN when several accounts see the cluster", async () => {
    const { client } = setup({ accountIds: ["a1", "a2"] });
    const select = await screen.findByLabelText("Account");
    await screen.findByRole("option", { name: "two@example.com" });
    fireEvent.change(select, { target: { value: "a2" } });
    expect(client.invoke).toHaveBeenCalledWith(IPC.setOverrides, "k1", { accountId: "a2" });
  });

  it("drops a stored account that no longer sees the cluster when another switch changes", async () => {
    const { client } = setup(
      { privateFqdn: "c.privatelink.westeurope.azmk8s.io" },
      { overrides: { mode: "entra", accountId: "gone" } },
    );
    const select = await screen.findByLabelText("Public / Private API server");
    fireEvent.change(select, { target: { value: "private" } });
    expect(client.invoke).toHaveBeenCalledWith(IPC.setOverrides, "k1", { mode: "entra", server: "private" });
  });

  it("says next to every switch that it takes effect after reconnect", async () => {
    setup({
      localAccountsDisabled: false,
      privateFqdn: "c.privatelink.westeurope.azmk8s.io",
      accountIds: ["a1", "a2"],
    });
    await screen.findByLabelText("Account");
    expect(screen.getAllByText("Takes effect after reconnect")).toHaveLength(3);
  });

  it("shows no reconnect note without switches", async () => {
    setup({});
    await screen.findByText("one@example.com");
    expect(screen.queryByText("Takes effect after reconnect")).toBeNull();
  });

  it("refreshes the cluster config", async () => {
    const { client } = setup({});
    fireEvent.click(await screen.findByRole("button", { name: "Refresh cluster config" }));
    expect(client.invoke).toHaveBeenCalledWith(IPC.refreshCluster, "k1");
  });

  it("resets admin credentials and shows the returned note", async () => {
    const fake = fakeClient({
      [IPC.status]: { ok: true, value: status },
      [IPC.resetAdmin]: { ok: true, value: "takes effect after reconnect" },
    });
    const store: ClusterStore = {
      clusters: { k1: { ...base, localAccountsDisabled: false } },
      overrides: { k1: { mode: "admin" } },
      clusterInfo: { k1: goodInfo },
    };
    render(<AzureSettingsView entity={{ getId: () => "k1" }} client={fake.client} store={store} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reset admin credentials" }));
    await waitFor(() =>
      expect(Renderer.Component.Notifications.ok).toHaveBeenCalledWith("takes effect after reconnect"),
    );
  });

  it("explains unavailable connection details with the role to ask for, and shows the cluster's events", async () => {
    const error = "no access to cluster config: listClusterAdminCredential denied (403)";
    setup({}, { info: { endpoints: {}, error } });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain(error);
    expect(banner.textContent).toContain("Azure Kubernetes Service Cluster Admin Role");
    expect(await screen.findByText(/^Recent events of /)).toBeTruthy();
  });

  it("says so when the cluster is not in the discovered list", () => {
    const fake = fakeClient();
    render(
      <AzureSettingsView
        entity={{ getId: () => "missing" }}
        client={fake.client}
        store={{ clusters: {}, overrides: {}, clusterInfo: {} }}
      />,
    );
    expect(screen.getByText(/not in the last discovered list/)).toBeTruthy();
  });

  it("offers Reset admin credentials only when admin is the selected mode, like the cluster menu", async () => {
    setup({ localAccountsDisabled: false });
    await screen.findByText("one@example.com");
    expect(screen.queryByRole("button", { name: "Reset admin credentials" })).toBeNull();
  });

  it("offers Reset admin credentials for a cluster that uses admin", async () => {
    setup({ localAccountsDisabled: false }, { overrides: { mode: "admin" } });
    expect(await screen.findByRole("button", { name: "Reset admin credentials" })).toBeTruthy();
  });

  it("marks each fact name as a row header", async () => {
    setup({});
    await screen.findByText("one@example.com");
    expect(screen.getAllByRole("rowheader").map((h) => h.textContent)).toContain("Account");
  });
});
