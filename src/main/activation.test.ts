import { describe, expect, it, vi } from "vitest";
import { type AksStatus, IPC } from "../common/ipc";
import { deactivateServices, guardActivation, settleWithin, startCatalog } from "./activation";
import { createUnavailableHandlers } from "./handlers";

function harness() {
  const bound = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const handle = vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
    if (bound.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
    bound.set(channel, handler);
  });
  const broadcast = vi.fn((_status: AksStatus) => undefined);
  const log = vi.fn((_message: string) => undefined);
  return { bound, handle, broadcast, log };
}

/** Every request channel the extension binds: all of `IPC` but the `statusChanged` broadcast. */
const CHANNELS = Object.keys(IPC).length - 1;

const status = (): AksStatus => ({
  storage: "available",
  helper: "ok",
  endpoint: "ok",
  accounts: [],
  refreshing: false,
  signingIn: false,
});

describe("guardActivation", () => {
  it("binds status-only handlers with the error when setup throws before binding", async () => {
    const h = harness();
    await guardActivation(
      { handle: h.handle, broadcast: h.broadcast, log: h.log, source: () => "safeStorage" },
      async () => {
        throw new Error("Could not decrypt a credential");
      },
    );
    const status = (await h.bound.get(IPC.status)?.({})) as { ok: true; value: AksStatus };
    expect(status.ok).toBe(true);
    expect(status.value).toMatchObject({
      storage: "unavailable",
      storageSource: "safeStorage",
      error: "The AKS connector could not start: Could not decrypt a credential",
    });
    await expect(h.bound.get(IPC.addAccount)?.({})).resolves.toEqual({
      ok: false,
      error: "The AKS connector could not start: Could not decrypt a credential",
    });
    expect(h.broadcast).toHaveBeenCalledWith(status.value);
    expect(h.log).toHaveBeenCalled();
    expect(h.bound.size).toBe(CHANNELS);
  });

  it("does not bind twice when setup throws after binding", async () => {
    const h = harness();
    const status: AksStatus = {
      storage: "available",
      helper: "ok",
      endpoint: "ok",
      accounts: [],
      refreshing: false,
      signingIn: false,
    };
    await guardActivation({ handle: h.handle, broadcast: h.broadcast, log: h.log }, async (bind) => {
      await bind(createUnavailableHandlers(() => status));
      throw new Error("late");
    });
    expect(h.handle).toHaveBeenCalledTimes(CHANNELS);
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining("late"));
  });

  it("binds nothing when the extension was deactivated before setup got to binding", async () => {
    const h = harness();
    let active = true;
    let reachedAfterBind = false;
    const status: AksStatus = {
      storage: "available",
      helper: "ok",
      endpoint: "ok",
      accounts: [],
      refreshing: false,
      signingIn: false,
    };
    await guardActivation(
      { handle: h.handle, broadcast: h.broadcast, log: h.log, isActive: () => active },
      async (bind) => {
        // A keychain prompt outlasts the deactivation deadline; the host has already disposed of the IPC.
        active = false;
        await bind(createUnavailableHandlers(() => status));
        reachedAfterBind = true;
      },
    );
    expect(h.handle).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(reachedAfterBind).toBe(false);
  });

  it("binds no fallback handlers when setup fails after a deactivation", async () => {
    const h = harness();
    let active = true;
    await guardActivation(
      { handle: h.handle, broadcast: h.broadcast, log: h.log, isActive: () => active },
      async () => {
        active = false;
        throw new Error("Could not decrypt a credential");
      },
    );
    expect(h.handle).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it("waits for a channel a previous instance still holds, then binds", async () => {
    const h = harness();
    h.bound.set(IPC.refresh, async () => "previous");
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
      // The previous instance's teardown removes its handler meanwhile.
      if (clock >= 500) h.bound.delete(IPC.refresh);
    });
    await guardActivation(
      {
        handle: h.handle,
        broadcast: h.broadcast,
        log: h.log,
        claim: { deadlineMs: 5000, stepMs: 250, sleep, now: () => clock },
      },
      async (bind) => bind(createUnavailableHandlers(() => status())),
    );
    expect(h.bound.size).toBe(CHANNELS);
    await expect(h.bound.get(IPC.refresh)?.({})).resolves.not.toBe("previous");
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(h.log).not.toHaveBeenCalled();
  });

  it("releases a channel the previous instance will never release itself", async () => {
    const h = harness();
    h.bound.set(IPC.status, async () => "previous");
    const release = vi.fn((channel: string) => h.bound.delete(channel));
    await guardActivation(
      { handle: h.handle, broadcast: h.broadcast, log: h.log, claim: { deadlineMs: 5000, stepMs: 250, release } },
      async (bind) => bind(createUnavailableHandlers(() => status())),
    );
    expect(release).toHaveBeenCalledWith(IPC.status);
    expect(h.bound.size).toBe(CHANNELS);
  });

  it("rejects and reports the error when a channel stays held past the deadline", async () => {
    const h = harness();
    h.bound.set(IPC.status, async () => "previous");
    let clock = 0;
    const activation = guardActivation(
      {
        handle: h.handle,
        broadcast: h.broadcast,
        log: h.log,
        claim: { deadlineMs: 1000, stepMs: 250, sleep: async (ms) => void (clock += ms), now: () => clock },
      },
      async (bind) => bind(createUnavailableHandlers(() => status())),
    );
    await expect(activation).rejects.toThrow(/still held by a previous instance/);
    expect(h.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining("still held by a previous instance") }),
    );
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining("activation failed"));
  });

  it("resolves quietly when setup succeeds", async () => {
    const h = harness();
    await guardActivation({ handle: h.handle, broadcast: h.broadcast, log: h.log }, async () => undefined);
    expect(h.log).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
  });
});

describe("settleWithin", () => {
  it("resolves when every promise settled, rejections included", async () => {
    await expect(settleWithin([Promise.resolve(1), Promise.reject(new Error("x"))], 1000)).resolves.toBe(true);
  });

  it("gives up after the bound and reports it", async () => {
    vi.useFakeTimers();
    try {
      const pending = settleWithin([new Promise(() => undefined)], 8000);
      await vi.advanceTimersByTimeAsync(8000);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("deactivateServices", () => {
  function services(calls: string[]) {
    return {
      controller: {
        dispose: () => void calls.push("dispose"),
        exclusive: async <T>(task: () => Promise<T>): Promise<T> => {
          calls.push("exclusive");
          return task();
        },
      },
      broker: { invalidateAll: () => void calls.push("invalidateAll") },
      catalog: { drain: async () => void calls.push("catalog.drain") },
      secrets: { drain: async () => void calls.push("secrets.drain") },
    };
  }

  /** Hands over once, as the real `take` does: it forgets what it handed over. */
  const once = <T>(value: T) => {
    let taken = false;
    return () => {
      if (taken) return {};
      taken = true;
      return value;
    };
  };

  it("stops everything in order once activation settled", async () => {
    const calls: string[] = [];
    const log = vi.fn();
    await deactivateServices({
      activation: Promise.resolve(),
      take: once({ services: services(calls), server: { stop: async () => void calls.push("stop") } }),
      deadlineMs: 1000,
      log,
    });
    expect(calls).toEqual(["dispose", "invalidateAll", "stop", "exclusive", "catalog.drain", "secrets.drain"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("bounds a server stop that never finishes by the shared deadline", async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const log = vi.fn();
      let settled = false;
      const pending = deactivateServices({
        activation: Promise.resolve(),
        take: once({ services: services(calls), server: { stop: () => new Promise<void>(() => undefined) } }),
        deadlineMs: 8000,
        log,
      }).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(8000);
      expect(settled).toBe(true);
      await pending;
      expect(log).toHaveBeenCalledWith(expect.stringContaining("did not finish"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops what is running before waiting for the activation, and what it hands over after", async () => {
    const calls: string[] = [];
    let finish!: () => void;
    const activation = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const handed: Array<ReturnType<typeof services>> = [services(calls)];
    const take = vi.fn(() => {
      const next = handed.shift();
      return next ? { services: next, server: { stop: async () => void calls.push("stop") } } : {};
    });
    const pending = deactivateServices({ activation, take, deadlineMs: 1000, log: vi.fn() });
    await new Promise((r) => setTimeout(r, 5));
    // Stopped before the activation settled.
    expect(calls.slice(0, 3)).toEqual(["dispose", "invalidateAll", "stop"]);
    // The activation hands over a late server meanwhile.
    const late: string[] = [];
    handed.push(services(late));
    finish();
    await pending;
    expect(take).toHaveBeenCalledTimes(2);
    expect(late).toEqual(["dispose", "invalidateAll", "exclusive", "catalog.drain", "secrets.drain"]);
  });
});

describe("startCatalog", () => {
  function controller(calls: string[]) {
    return {
      seedAccounts: vi.fn(() => void calls.push("seed")),
      forgetClusters: vi.fn(async () => void calls.push("forget")),
      applyAll: vi.fn(async () => void calls.push("apply")),
      refresh: vi.fn(async () => void calls.push("refresh")),
      update: vi.fn(),
    };
  }
  const someone = { accountId: "a", username: "a@example.com", homeTenantId: "h" };

  it("does nothing when deactivated while the accounts were read", async () => {
    const calls: string[] = [];
    let active = true;
    await startCatalog({
      alive: () => active,
      accounts: async () => {
        active = false;
        return [];
      },
      controller: controller(calls),
    });
    expect(calls).toEqual([]);
  });

  it("forgets the stored clusters when no account is signed in", async () => {
    const calls: string[] = [];
    await startCatalog({ alive: () => true, accounts: async () => [], controller: controller(calls) });
    expect(calls).toEqual(["seed", "forget"]);
  });

  it("applies the stored clusters and then refreshes when accounts exist", async () => {
    const calls: string[] = [];
    await startCatalog({ alive: () => true, accounts: async () => [someone], controller: controller(calls) });
    expect(calls).toEqual(["seed", "apply", "refresh"]);
  });

  it("puts a failure into the status", async () => {
    const c = controller([]);
    await startCatalog({
      alive: () => true,
      accounts: async () => {
        throw new Error("keychain denied");
      },
      controller: c,
    });
    expect(c.update).toHaveBeenCalledWith({ error: "keychain denied" });
  });
});
