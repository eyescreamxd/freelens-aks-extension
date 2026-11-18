// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { observable, runInAction } from "mobx";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { AksStore } from "../common/store";
import { AzureCatalogView } from "./catalog-view";

import type { AksCluster } from "../common/model";

const T1 = "11111111-1111-1111-1111-111111111111";
const K1 = "1".repeat(64);
const K2 = "2".repeat(64);

const cluster = (key: string, extra: Partial<AksCluster> = {}): AksCluster => ({
  key,
  resourceId: `/subscriptions/sub-1/resourceGroups/rg-main/providers/Microsoft.ContainerService/managedClusters/${key}`,
  name: "alpha",
  tenantId: T1,
  tenantName: "Contoso",
  subscriptionId: "sub-1",
  subscriptionName: "Prod",
  resourceGroup: "rg-main",
  location: "westeurope",
  kubernetesVersion: "1.30.4",
  powerState: "Running",
  aadManaged: true,
  aadLegacy: false,
  azureRbac: true,
  localAccountsDisabled: false,
  privateCluster: false,
  accountIds: ["a"],
  ...extra,
});

function setup(
  clusters: AksCluster[],
  opts: { phases?: Record<string, string>; view?: AksStore["catalogView"]; error?: string; accounts?: string[] } = {},
) {
  const store = new AksStore();
  if (opts.accounts !== undefined) store.setAccountOrder(opts.accounts);
  store.setClusters(Object.fromEntries(clusters.map((c) => [c.key, c])));
  if (opts.error !== undefined) store.setInfo(clusters[0].key, { endpoints: {}, error: opts.error });
  if (opts.view !== undefined) store.setCatalogView(opts.view);
  const phases = opts.phases ?? Object.fromEntries(clusters.map((c) => [c.key, "disconnected"]));
  const entities = {
    getById: (id: string) => (Object.hasOwn(phases, id) ? { status: { phase: phases[id] } } : undefined),
  };
  const navigate = vi.fn();
  const setView = vi.fn();
  // The renderer never writes the store: main does, and the host syncs it back.
  const storeWrite = vi.spyOn(store, "setCatalogView");
  const { container } = render(
    <AzureCatalogView store={store} entities={entities} navigate={navigate} setView={setView} />,
  );
  return { store, navigate, setView, storeWrite, container };
}

/** A cluster's Connect button, named after the cluster. */
const connect = (name: string) => screen.getByRole("button", { name: `Connect ${name}` }) as HTMLButtonElement;
/** The list item of a cluster, found through its Connect button. */
const row = (name: string) => within(connect(name).closest("li") as HTMLElement);

describe("AzureCatalogView", () => {
  it("shows a sign-in hint when there are no clusters and no accounts", () => {
    setup([]);
    expect(screen.getByText(/Sign in in Preferences → Azure AKS/)).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("renders nothing when accounts are signed in but there are no clusters", () => {
    const { container } = setup([], { accounts: ["a"] });
    expect(container.firstChild).toBeNull();
  });

  it("renders the tree for stored clusters even without accounts", () => {
    setup([cluster(K1)], { accounts: [] });
    expect(screen.getByText("alpha")).toBeTruthy();
  });

  it("compact view lists tenant, subscription and cluster names with status and Connect", () => {
    setup([cluster(K1), cluster(K2, { name: "beta" })], { phases: { [K1]: "connected", [K2]: "connecting" } });
    expect(screen.getByText("Contoso")).toBeTruthy();
    expect(screen.getByText("Prod")).toBeTruthy();
    expect(row("alpha").getByText("connected")).toBeTruthy();
    expect(row("beta").getByText("connecting")).toBeTruthy();
    expect(connect("alpha")).toBeTruthy();
    expect(screen.queryByText("1.30.4")).toBeNull();
    expect(screen.queryByText("westeurope")).toBeNull();
  });

  it("compact view shows a power state other than Running and keeps Connect enabled", () => {
    setup([cluster(K1, { powerState: "Stopped" }), cluster(K2, { name: "beta" })]);
    expect(row("alpha").getByText("Stopped")).toBeTruthy();
    const button = connect("alpha");
    expect(button.disabled).toBe(false);
    expect(button.title).toBe("The cluster is Stopped in Azure");
    expect(row("beta").queryByText("Running")).toBeNull();
  });

  it("labels a tenant and subscription without names by their IDs", () => {
    setup([cluster(K1, { tenantName: "", subscriptionName: "" })]);
    expect(screen.getByText(T1)).toBeTruthy();
    expect(screen.getByText("sub-1")).toBeTruthy();
  });

  it("shows the config error in the compact view too", () => {
    setup([cluster(K1)], { error: "no access to listClusterUserCredential" });
    expect(row("alpha").getByText(/no access to listClusterUserCredential/)).toBeTruthy();
  });

  it("detailed view adds version, region, power state, auth mode, resource group and the config error", () => {
    setup([cluster(K1)], { view: { mode: "detailed", collapsed: false }, error: "no access" });
    const r = row("alpha");
    expect(r.getByText("1.30.4")).toBeTruthy();
    expect(r.getByText("westeurope")).toBeTruthy();
    expect(r.getByText("Running")).toBeTruthy();
    expect(r.getByText("entra-azure-rbac")).toBeTruthy();
    expect(r.getByText("rg-main")).toBeTruthy();
    expect(r.getByText(/no access/)).toBeTruthy();
  });

  it("detailed view follows the stored sign-in override", () => {
    const { store } = setup([cluster(K1)], { view: { mode: "detailed", collapsed: false } });
    act(() => store.setOverrides(K1, { mode: "admin" }));
    expect(row("alpha").getByText("admin")).toBeTruthy();
  });

  it("toggle asks to store the mode and follows the store once main has saved it", () => {
    const { setView, storeWrite, store } = setup([cluster(K1)]);
    fireEvent.click(screen.getByRole("button", { name: "Detailed" }));
    expect(setView).toHaveBeenCalledWith({ mode: "detailed", collapsed: false });
    expect(storeWrite).not.toHaveBeenCalled();
    expect(screen.queryByText("1.30.4")).toBeNull();
    act(() => store.setCatalogView({ mode: "detailed", collapsed: false }));
    expect(row("alpha").getByText("1.30.4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    expect(setView).toHaveBeenLastCalledWith({ mode: "compact", collapsed: false });
  });

  it("collapse asks to store the collapsed view and hides the tree once saved", () => {
    const { setView, storeWrite, store } = setup([cluster(K1)]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    expect(setView).toHaveBeenCalledWith({ mode: "compact", collapsed: true });
    expect(storeWrite).not.toHaveBeenCalled();
    act(() => store.setCatalogView({ mode: "compact", collapsed: true }));
    expect(screen.queryByText("alpha")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(setView).toHaveBeenLastCalledWith({ mode: "compact", collapsed: false });
  });

  it("Collapse reports whether the tree is expanded and which list it controls", () => {
    const { store } = setup([cluster(K1)]);
    const collapse = screen.getByRole("button", { name: "Collapse" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    const list = document.getElementById(collapse.getAttribute("aria-controls") ?? "");
    expect(list?.tagName).toBe("UL");
    act(() => store.setCatalogView({ mode: "compact", collapsed: true }));
    const expand = screen.getByRole("button", { name: "Expand" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.hasAttribute("aria-controls")).toBe(false);
  });

  it("names each Connect button after its cluster", () => {
    setup([cluster(K1), cluster(K2, { name: "beta" })]);
    expect(connect("alpha")).not.toBe(connect("beta"));
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("starts collapsed when the stored view is collapsed", () => {
    setup([cluster(K1)], { view: { mode: "detailed", collapsed: true } });
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.getByRole("button", { name: "Expand" })).toBeTruthy();
  });

  it("Connect navigates to /cluster/<key>", () => {
    const { navigate } = setup([cluster(K1)]);
    fireEvent.click(connect("alpha"));
    expect(navigate).toHaveBeenCalledWith(`/cluster/${K1}`);
  });

  it("cluster without a catalog entity shows unknown status and a disabled Connect", () => {
    const { navigate } = setup([cluster(K1)], { phases: {} });
    expect(row("alpha").getByText("unknown")).toBeTruthy();
    const button = connect("alpha");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a deleting cluster shows deleting and a disabled Connect; a connected one an enabled Connect", () => {
    setup([cluster(K1), cluster(K2, { name: "beta" })], { phases: { [K1]: "deleting", [K2]: "connected" } });
    expect(row("alpha").getByText("deleting")).toBeTruthy();
    expect(connect("alpha").disabled).toBe(true);
    expect(connect("beta").disabled).toBe(false);
  });

  it("an unrecognised phase shows unknown", () => {
    setup([cluster(K1)], { phases: { [K1]: "warming-up" } });
    expect(row("alpha").getByText("unknown")).toBeTruthy();
  });

  it("re-renders when an entity's phase changes", () => {
    const store = new AksStore();
    store.setClusters({ [K1]: cluster(K1) });
    // The host's registry reads an observable map, as this fake does.
    const phases = observable.map<string, string>({ [K1]: "disconnected" });
    const entities = {
      getById: (id: string) => {
        const phase = phases.get(id);
        return phase === undefined ? undefined : { status: { phase } };
      },
    };
    render(<AzureCatalogView store={store} entities={entities} navigate={vi.fn()} setView={vi.fn()} />);
    expect(row("alpha").getByText("disconnected")).toBeTruthy();
    act(() => runInAction(() => phases.set(K1, "connected")));
    expect(row("alpha").getByText("connected")).toBeTruthy();
    act(() => runInAction(() => phases.delete(K1)));
    expect(row("alpha").getByText("unknown")).toBeTruthy();
  });

  it("re-renders when the store changes", () => {
    const { store } = setup([cluster(K1)], { phases: { [K1]: "disconnected", [K2]: "connected" } });
    expect(screen.queryByText("beta")).toBeNull();
    act(() => store.setClusters({ [K1]: cluster(K1), [K2]: cluster(K2, { name: "beta" }) }));
    expect(row("beta").getByText("connected")).toBeTruthy();
    act(() => store.setClusters({}));
    expect(screen.getByText(/Sign in in Preferences → Azure AKS/)).toBeTruthy();
  });
});
