import { Renderer } from "@freelensapp/extensions";
import { afterEach, describe, expect, it, vi } from "vitest";
import AksRenderer from "./index";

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

  it("adds the Azure block above the cluster table in the root frame", async () => {
    frame.root = true;
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on: vi.fn(),
      off: vi.fn(),
    } as never);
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
