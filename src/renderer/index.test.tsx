import { Renderer } from "@freelensapp/extensions";
import { afterEach, describe, expect, it, vi } from "vitest";
import AksRenderer from "./index";
import { HELPER_FAILED } from "./notify";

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

  it("reports a failed helper from the current status once, even when a broadcast repeats it", async () => {
    frame.root = true;
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on: vi.fn(),
      off: vi.fn(),
    } as never);
    const failed = {
      storage: "available",
      helper: "failed",
      endpoint: "ok",
      accounts: [],
      refreshing: false,
      signingIn: false,
    };
    let broadcast: ((event: unknown, ...args: unknown[]) => void) | undefined;
    const listen = vi.fn((_channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      broadcast = listener;
      return vi.fn();
    });
    const invoke = vi.fn(async () => ({ ok: true, value: failed }));
    vi.spyOn(Renderer.Ipc, "createInstance").mockReturnValue({ invoke, listen } as never);
    const error = vi.spyOn(Renderer.Component.Notifications, "error");
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(HELPER_FAILED));
    broadcast?.({}, failed);
    expect(error).toHaveBeenCalledTimes(1);
    ext.onDeactivate();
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

  it("exposes the subscription and resource group catalog columns", async () => {
    frame.root = true;
    vi.spyOn(Renderer.Catalog.catalogCategories, "getForGroupKind").mockReturnValue({
      on: vi.fn(),
      off: vi.fn(),
    } as never);
    const ext = new AksRenderer(undefined as never);
    await ext.onActivate();
    expect(ext.additionalCategoryColumns.map((c) => c.id)).toEqual(["aks-subscription", "aks-resource-group"]);
    ext.onDeactivate();
  });
});
