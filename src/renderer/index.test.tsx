// @vitest-environment jsdom
import { Common, Renderer } from "@freelensapp/extensions";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/ipc";
import { AksStore } from "../common/store";
import AksRenderer from "./index";

import type { AksCluster } from "../common/model";

const frame = vi.hoisted(() => ({ root: true }));
vi.mock("./frame", () => ({ isRootFrame: () => frame.root }));

describe("AksRenderer.onActivate", () => {
  afterEach(() => vi.restoreAllMocks());

  it("registers the status listener and the context menu in the root frame, and disposes them", async () => {
    frame.root = true;
    const on = vi.fn();
    const off = vi.fn();
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({ on, off } as never);
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(on).toHaveBeenCalledWith("contextMenuOpen", expect.any(Function));
    ext.onDeactivate();
    expect(off).toHaveBeenCalledWith("contextMenuOpen", on.mock.calls[0][1]);
  });

  it("registers neither listener nor menu in a cluster frame, but keeps the declarative fields", async () => {
    frame.root = false;
    const on = vi.fn();
    const spy = vi
      .spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind")
      .mockReturnValue({ on, off: vi.fn() } as never);
    const listen = vi.fn(() => vi.fn());
    vi.spyOn(Renderer.Ipc, "createInstance").mockReturnValue({ invoke: vi.fn(), listen } as never);
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(spy).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(ext.entitySettings).toHaveLength(1);
  });

  it("exposes the tenant, subscription and resource group catalog columns", async () => {
    frame.root = true;
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on: vi.fn(),
      off: vi.fn(),
    } as never);
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(ext.additionalCategoryColumns.map((c) => c.id)).toEqual([
      "aks-tenant",
      "aks-subscription",
      "aks-resource-group",
    ]);
    ext.onDeactivate();
  });

  const KEY = "1".repeat(64);
  const stored: AksCluster = {
    key: KEY,
    resourceId: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/alpha",
    name: "alpha",
    tenantId: "11111111-1111-1111-1111-111111111111",
    tenantName: "Contoso",
    subscriptionId: "s",
    subscriptionName: "Prod",
    resourceGroup: "rg",
    location: "westeurope",
    kubernetesVersion: "1.30.0",
    powerState: "Running",
    aadManaged: true,
    aadLegacy: false,
    azureRbac: false,
    localAccountsDisabled: false,
    privateCluster: false,
    accountIds: ["a"],
  };

  /** Activates in the root frame with one stored cluster, its entity and a spied IPC; renders the registered block. */
  async function renderBlock(saved: { ok: boolean; error?: string }) {
    frame.root = true;
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on: vi.fn(),
      off: vi.fn(),
    } as never);
    const store = new AksStore();
    store.setClusters({ [KEY]: stored });
    vi.spyOn(AksStore, "getInstanceOrCreate").mockReturnValue(store as never);
    vi.spyOn(Renderer.Catalog.catalogEntities, "getById").mockImplementation((id) =>
      id === KEY ? ({ status: { phase: "disconnected" } } as never) : undefined,
    );
    const navigate = vi.spyOn(Renderer.Navigation, "navigate");
    const invoke = vi.fn(async () => saved);
    vi.spyOn(Renderer.Ipc, "createInstance").mockReturnValue({ invoke, listen: vi.fn(() => vi.fn()) } as never);
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(ext.customCategoryViews).toEqual([
      {
        kind: "KubernetesCluster",
        group: "entity.k8slens.dev",
        priority: 10,
        components: { View: expect.any(Function) },
      },
    ]);
    const { View } = ext.customCategoryViews[0].components;
    render(createElement(View, { category: {} as never }));
    return { ext, navigate, invoke };
  }

  it("adds the Azure block above the cluster table in the root frame, wired to the host and main", async () => {
    const { ext, navigate, invoke } = await renderBlock({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: "Connect alpha" }));
    expect(navigate).toHaveBeenCalledWith(`/cluster/${KEY}`);
    fireEvent.click(screen.getByRole("button", { name: "Detailed" }));
    expect(invoke).toHaveBeenCalledWith(IPC.setCatalogView, { mode: "detailed", collapsed: false });
    ext.onDeactivate();
  });

  it("logs a warning when main does not save the catalog view", async () => {
    const warn = vi.mocked(Common.logger.warn);
    warn.mockClear();
    const { ext } = await renderBlock({ ok: false, error: "Invalid catalog view" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith("[AKS-CONNECTOR]: could not save the catalog view: Invalid catalog view"),
    );
    ext.onDeactivate();
  });

  it("adds no Azure block in a cluster frame, but keeps the columns", async () => {
    frame.root = false;
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(ext.customCategoryViews).toEqual([]);
    expect(ext.additionalCategoryColumns).toHaveLength(3);
  });
});
