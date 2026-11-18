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
});
