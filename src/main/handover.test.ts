import { action, observable } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearOccupant, gateWrites, hostChannel, isOccupant, takeOver } from "./handover";

afterEach(() => clearOccupant());

const occupant = (deactivation?: Promise<void>) => ({ stop: vi.fn(async () => undefined), deactivation });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("takeOver", () => {
  it("releases nothing when there was no previous instance", async () => {
    const first = occupant();
    const takeover = await takeOver(first, 100);
    expect(takeover.mayRelease()).toBe(false);
    expect(isOccupant(first)).toBe(true);
  });

  it("stops a previous instance the host never deactivated, and lets its channels go", async () => {
    const lost = occupant();
    await takeOver(lost, 100);
    const next = occupant();
    const takeover = await takeOver(next, 100);
    expect(lost.stop).toHaveBeenCalledTimes(1);
    expect(takeover.mayRelease()).toBe(true);
    expect(isOccupant(lost)).toBe(false);
  });

  it("bounds the stop of a previous instance that never finishes stopping", async () => {
    const stuck = { stop: () => new Promise<void>(() => undefined), deactivation: undefined };
    await takeOver(stuck, 100);
    const takeover = await takeOver(occupant(), 10);
    expect(takeover.mayRelease()).toBe(true);
  });

  it("leaves the channels of an instance being deactivated until its onDeactivate returned", async () => {
    let returned: () => void = () => undefined;
    const deactivating = occupant(
      new Promise<void>((resolve) => {
        returned = resolve;
      }),
    );
    await takeOver(deactivating, 100);
    const takeover = await takeOver(occupant(), 100);
    expect(deactivating.stop).not.toHaveBeenCalled();
    expect(takeover.mayRelease()).toBe(false);
    returned();
    await tick();
    await tick();
    expect(takeover.mayRelease()).toBe(true);
  });
});

describe("hostChannel", () => {
  it("names a channel as the host does: a sha256 of the extension id, then the channel", () => {
    expect(hostChannel("freelens-aks-extension", "aks:status")).toMatch(/^extensions@[0-9a-f]{64}:aks:status$/);
  });
});

describe("gateWrites", () => {
  class Store {
    @observable accessor order: string[] = [];
    @action setOrder(order: string[]): void {
      this.order = order;
    }
  }

  it("reads through, and drops the writes once closed", () => {
    const store = new Store();
    let open = true;
    const gated = gateWrites(store, () => open, ["setOrder"]);
    gated.setOrder(["a"]);
    expect(gated.order).toEqual(["a"]);
    open = false;
    gated.setOrder(["b"]);
    expect(store.order).toEqual(["a"]);
    expect(gated.order).toEqual(["a"]);
  });
});
