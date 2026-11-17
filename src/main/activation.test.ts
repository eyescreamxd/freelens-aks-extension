import { describe, expect, it, vi } from "vitest";
import { type AksStatus, IPC } from "../common/ipc";
import { guardActivation, settleWithin } from "./activation";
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
    expect(h.bound.size).toBe(8);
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
      bind(createUnavailableHandlers(() => status));
      throw new Error("late");
    });
    expect(h.handle).toHaveBeenCalledTimes(8);
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining("late"));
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
