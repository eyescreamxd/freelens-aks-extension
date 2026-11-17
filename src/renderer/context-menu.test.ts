import { Renderer } from "@freelensapp/extensions";
import { describe, expect, it, vi } from "vitest";
import { aksMenuItems, registerContextMenu } from "./context-menu";

const entity = (source: string, auth?: string) => ({
  getId: () => "abc123",
  metadata: { source, labels: auth === undefined ? {} : { "aks-auth": auth } },
});

const deps = () => ({ navigate: vi.fn(), resetAdmin: vi.fn(async () => {}) });

describe("aksMenuItems", () => {
  it("adds nothing for a cluster of another source", () => {
    expect(aksMenuItems(entity("local", "entra"), deps())).toEqual([]);
  });

  it("offers Settings for an Entra cluster, navigating to the entity settings", () => {
    const d = deps();
    const items = aksMenuItems(entity("azure-aks", "entra"), d);
    expect(items.map((i) => i.title)).toEqual(["Settings"]);
    items[0].onClick();
    expect(d.navigate).toHaveBeenCalledWith("/entity/abc123/settings");
  });

  it("adds Reset admin credentials when the selected mode is admin", () => {
    const d = deps();
    const items = aksMenuItems(entity("azure-aks", "admin"), d);
    expect(items.map((i) => i.title)).toEqual(["Settings", "Reset admin credentials"]);
    items[1].onClick();
    expect(d.resetAdmin).toHaveBeenCalledWith("abc123");
  });
});

describe("registerContextMenu", () => {
  it("subscribes to contextMenuOpen and removes the same handler on dispose", () => {
    const on = vi.fn();
    const off = vi.fn();
    const getForGroupKind = vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on,
      off,
    } as never);
    const dispose = registerContextMenu(deps());
    expect(getForGroupKind).toHaveBeenCalledWith("entity.k8slens.dev", "KubernetesCluster");
    expect(on).toHaveBeenCalledWith("contextMenuOpen", expect.any(Function));

    const handler = on.mock.calls[0][1];
    const menuItems: unknown[] = [];
    handler(entity("azure-aks", "entra"), { menuItems });
    expect(menuItems).toHaveLength(1);

    dispose();
    expect(off).toHaveBeenCalledWith("contextMenuOpen", handler);
    getForGroupKind.mockRestore();
  });

  it("returns a no-op disposer when the category is missing", () => {
    const spy = vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue(undefined);
    expect(() => registerContextMenu(deps())()).not.toThrow();
    spy.mockRestore();
  });
});
