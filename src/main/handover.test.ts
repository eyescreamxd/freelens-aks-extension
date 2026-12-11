import { action, observable } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearOccupant, gateWrites, hostChannel, isOccupant, releaseChannel, takeOver } from "./handover";

afterEach(() => clearOccupant());

const occupant = (deactivation?: Promise<void>) => ({
  stop: vi.fn(async () => undefined),
  seal: vi.fn(() => undefined),
  deactivation,
});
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
    const stuck = { stop: () => new Promise<void>(() => undefined), seal: () => undefined, deactivation: undefined };
    await takeOver(stuck, 100);
    const takeover = await takeOver(occupant(), 10);
    expect(takeover.mayRelease()).toBe(true);
  });

  it("waits for an instance being deactivated, and leaves its channels until its onDeactivate returned", async () => {
    let returned: () => void = () => undefined;
    const deactivating = occupant(
      new Promise<void>((resolve) => {
        returned = resolve;
      }),
    );
    await takeOver(deactivating, 100);
    let settled = false;
    const taking = takeOver(occupant(), 1000).then((takeover) => {
      settled = true;
      return takeover;
    });
    await tick();
    expect(settled).toBe(false);
    expect(deactivating.stop).not.toHaveBeenCalled();
    returned();
    const takeover = await taking;
    await tick();
    await tick();
    expect(takeover.mayRelease()).toBe(true);
  });

  it("stops waiting for an instance whose deactivation never ends after the bound", async () => {
    vi.useFakeTimers();
    try {
      await takeOver(occupant(new Promise<void>(() => undefined)), 100);
      let settled = false;
      const taking = takeOver(occupant(), 500).then((takeover) => {
        settled = true;
        return takeover;
      });
      await vi.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect((await taking).mayRelease()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("takeOver and an uninstall wipe", () => {
  it("waits for the uninstall wipe that a deactivated instance is running before it lets the next one read", async () => {
    let wiped: () => void = () => undefined;
    const wiping = new Promise<void>((resolve) => {
      wiped = resolve;
    });
    const old = { ...occupant(Promise.resolve()), wiping: () => wiping };
    await takeOver(old, 100);
    let settled = false;
    const taking = takeOver(occupant(), 1000).then(() => {
      settled = true;
    });
    await tick();
    await tick();
    expect(settled).toBe(false);
    wiped();
    await taking;
    expect(settled).toBe(true);
  });

  it("bounds the wait for a wipe that never ends", async () => {
    const old = { ...occupant(Promise.resolve()), wiping: () => new Promise<void>(() => undefined) };
    await takeOver(old, 100);
    await expect(takeOver(occupant(), 10)).resolves.toBeDefined();
  });
});

describe("takeOver sealing", () => {
  it("seals a lost instance after stopping it", async () => {
    const lost = occupant();
    await takeOver(lost, 100);
    await takeOver(occupant(), 100);
    expect(lost.seal).toHaveBeenCalledTimes(1);
    expect(lost.stop.mock.invocationCallOrder[0]).toBeLessThan(lost.seal.mock.invocationCallOrder[0]);
  });

  it("seals an instance whose deactivation overran the bound, before returning", async () => {
    const stuck = occupant(new Promise<void>(() => undefined));
    await takeOver(stuck, 100);
    await takeOver(occupant(), 10);
    expect(stuck.seal).toHaveBeenCalledTimes(1);
  });
});

describe("hostChannel", () => {
  it("names a channel as the host does: a sha256 of the extension id, then the channel", () => {
    expect(hostChannel("freelens-aks-extension", "aks:status")).toMatch(/^extensions@[0-9a-f]{64}:aks:status$/);
  });
});

describe("releaseChannel", () => {
  /** Electron's `ipcMain`: one handler per channel, a second one throws. */
  function ipcMain(names: string[]) {
    const handlers = new Set(names);
    return {
      handlers,
      handle: vi.fn((name: string) => {
        if (handlers.has(name)) throw new Error(`Attempted to register a second handler for '${name}'`);
        handlers.add(name);
      }),
      removeHandler: vi.fn((name: string) => void handlers.delete(name)),
    };
  }

  it("removes a channel registered under the name it computed", () => {
    const name = hostChannel("ext", "aks:status");
    const ipc = ipcMain([name]);
    expect(releaseChannel(name, ipc)).toBe(true);
    expect(ipc.handlers.has(name)).toBe(false);
  });

  it("reports a channel that is not registered under that name, and leaves no probe behind", () => {
    const name = hostChannel("ext", "aks:status");
    const ipc = ipcMain(["extensions@other-naming:aks:status"]);
    expect(releaseChannel(name, ipc)).toBe(false);
    expect([...ipc.handlers]).toEqual(["extensions@other-naming:aks:status"]);
  });
});

describe("gateWrites", () => {
  class Store {
    @observable accessor order: string[] = [];
    @action setOrder(order: string[]): void {
      this.order = order;
    }
  }

  it("answers a closed async writer with a resolved promise, so callers can await or chain it", async () => {
    const target = { write: vi.fn(async (value: string) => value) };
    let open = false;
    const gated = gateWrites(
      target,
      () => open,
      ["write"],
      () => Promise.resolve(undefined),
    );
    await expect(gated.write("x")).resolves.toBeUndefined();
    expect(target.write).not.toHaveBeenCalled();
    open = true;
    await expect(gated.write("y")).resolves.toBe("y");
  });

  it("tells the closed answer which writer was called", async () => {
    const target = { write: vi.fn(async () => "w"), remove: vi.fn(async () => "r") };
    const gated = gateWrites(
      target,
      () => false,
      ["write", "remove"],
      (writer) => (writer === "remove" ? Promise.reject(new Error("stopping")) : Promise.resolve(undefined)),
    );
    await expect(gated.write()).resolves.toBeUndefined();
    await expect(gated.remove()).rejects.toThrow("stopping");
    expect(target.write).not.toHaveBeenCalled();
    expect(target.remove).not.toHaveBeenCalled();
  });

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
