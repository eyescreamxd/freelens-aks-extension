import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activationEpoch,
  installPresence,
  managedInstallDirectory,
  nextActivationEpoch,
  once,
  type UninstallWatchDeps,
  watchForUninstall,
  wipeExtensionData,
} from "./uninstall";

describe("managedInstallDirectory", () => {
  const root = path.resolve("user-data", "extensions");

  it("is `<root>/<name>` for a `<root>/<name>/<version>-<digest8>` build", () => {
    expect(managedInstallDirectory(path.join(root, "name", "1.0.0-0123abcd", "dist"), root)).toBe(
      path.join(root, "name"),
    );
  });

  it("is undefined for a folder install outside the root, even one named like a build", () => {
    const home = path.resolve("home", "u");
    expect(
      managedInstallDirectory(
        path.join(home, "src", "aks-1a2b3c4d", "dist"),
        path.join(home, ".config", "Freelens", "extensions"),
      ),
    ).toBeUndefined();
  });

  it("is undefined under the root without a build segment", () => {
    expect(managedInstallDirectory(path.join(root, "name", "dist"), root)).toBeUndefined();
  });

  it("is undefined for a build one level too deep", () => {
    expect(managedInstallDirectory(path.join(root, "name", "x", "1.0.0-0123abcd", "dist"), root)).toBeUndefined();
  });

  it("is undefined under a sibling of the root", () => {
    expect(managedInstallDirectory(path.join(`${root}-old`, "name", "1.0.0-0123abcd", "dist"), root)).toBeUndefined();
  });
});

describe("activation epoch", () => {
  it("is shared through globalThis, so an upgraded bundle's activation is seen by the old one", () => {
    const before = activationEpoch();
    expect(nextActivationEpoch()).toBe(before + 1);
    expect(activationEpoch()).toBe(before + 1);
    const key = Symbol.for("freelens-aks-extension.activationEpoch");
    expect((globalThis as Record<symbol, unknown>)[key]).toBe(before + 1);
  });
});

/** A fake clock: `sleep` advances it at once. */
function harness(present: Array<boolean | Error>, overrides: Partial<UninstallWatchDeps> = {}) {
  let now = 0;
  const probes = [...present];
  const deps: UninstallWatchDeps = {
    installed: vi.fn(async () => {
      const next = probes.length > 1 ? probes.shift() : probes[0];
      if (next instanceof Error) throw next;
      return next ?? true;
    }),
    current: vi.fn(() => true),
    wipe: vi.fn(async () => undefined),
    now: () => now,
    sleep: vi.fn(async (ms: number) => {
      now += ms;
    }),
    intervalMs: 500,
    windowMs: 10_000,
    ...overrides,
  };
  return deps;
}

describe("watchForUninstall", () => {
  it("wipes at once when the install is already gone", async () => {
    const deps = harness([false]);
    await expect(watchForUninstall(deps)).resolves.toBe("wiped");
    expect(deps.wipe).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("wipes when a re-check finds the install gone", async () => {
    const deps = harness([true, true, false]);
    await expect(watchForUninstall(deps)).resolves.toBe("wiped");
    expect(deps.wipe).toHaveBeenCalledTimes(1);
    expect(deps.installed).toHaveBeenCalledTimes(3);
  });

  it("keeps everything when the install stays for the whole window", async () => {
    const deps = harness([true]);
    await expect(watchForUninstall(deps)).resolves.toBe("kept");
    expect(deps.wipe).not.toHaveBeenCalled();
    // At 0, 500, ..., 10000 ms: 21 probes, and no sleep past the window.
    expect(deps.installed).toHaveBeenCalledTimes(21);
    const slept = vi.mocked(deps.sleep).mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(slept).toBe(10_000);
  });

  it("counts a probe that fails as an install that is there", async () => {
    const deps = harness([new Error("EACCES"), true], { windowMs: 1_000 });
    await expect(watchForUninstall(deps)).resolves.toBe("kept");
    expect(deps.wipe).not.toHaveBeenCalled();
  });

  it("stops without wiping when a new activation starts during the window", async () => {
    let current = true;
    const deps = harness([true, false], {
      current: vi.fn(() => current),
      sleep: vi.fn(async () => {
        current = false;
      }),
    });
    await expect(watchForUninstall(deps)).resolves.toBe("superseded");
    expect(deps.wipe).not.toHaveBeenCalled();
  });

  it("does not wipe when a new activation started while the probe ran", async () => {
    let current = true;
    const deps = harness([false], {
      current: vi.fn(() => current),
      installed: vi.fn(async () => {
        current = false;
        return false;
      }),
    });
    await expect(watchForUninstall(deps)).resolves.toBe("superseded");
    expect(deps.wipe).not.toHaveBeenCalled();
  });

  it("never rejects, even when the wipe does", async () => {
    const deps = harness([false], { wipe: vi.fn(async () => Promise.reject(new Error("boom"))) });
    await expect(watchForUninstall(deps)).resolves.toBe("wiped");
  });
});

describe("installPresence", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "aks-uninstall-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("is true for a directory and false once it is gone", async () => {
    const probe = installPresence(dir);
    await expect(probe()).resolves.toBe(true);
    await rm(dir, { recursive: true, force: true });
    await expect(probe()).resolves.toBe(false);
  });
});

describe("once", () => {
  it("runs the task a single time and hands every caller the same promise", async () => {
    const task = vi.fn(async () => undefined);
    const run = once(task);
    await Promise.all([run(), run()]);
    await run();
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe("wipeExtensionData", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "aks-wipe-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  async function populate(): Promise<void> {
    await writeFile(path.join(folder, "credentials.json"), "{}");
    await writeFile(path.join(folder, "credentials.json.unreadable-20261117T000000000Z"), "{}");
    await writeFile(path.join(folder, ".credentials.0123456789abcdef.tmp"), "{}");
    await mkdir(path.join(folder, "kubeconfigs", "t"), { recursive: true });
    await writeFile(path.join(folder, "kubeconfigs", "t", "k.yaml"), "x");
    await mkdir(path.join(folder, "bin"));
    await writeFile(path.join(folder, "bin", "helper.mjs"), "x");
    await writeFile(path.join(folder, "unrelated.txt"), "keep");
  }

  it("clears the secrets, removes the extension's files and resets the store", async () => {
    await populate();
    const order: string[] = [];
    const secrets = { clearAll: vi.fn(async () => void order.push("secrets")) };
    const store = { wipe: vi.fn(() => void order.push("store")) };
    const log = vi.fn();
    await wipeExtensionData({ folder, secrets, store, log });
    expect(secrets.clearAll).toHaveBeenCalledTimes(1);
    expect(store.wipe).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["secrets", "store"]);
    expect(await readdir(folder)).toEqual(["unrelated.txt"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("goes on after a step fails and logs a fixed message", async () => {
    await populate();
    const secrets = { clearAll: vi.fn(async () => Promise.reject(new Error(`secret ${folder}`))) };
    const store = {
      wipe: vi.fn(() => {
        throw new Error("store");
      }),
    };
    const log = vi.fn();
    await expect(wipeExtensionData({ folder, secrets, store, log })).resolves.toBeUndefined();
    expect(await readdir(folder)).toEqual(["unrelated.txt"]);
    expect(log.mock.calls.map(([m]) => m)).toEqual([
      "[AKS-CONNECTOR]: uninstall cleanup: clearing the secrets failed",
      "[AKS-CONNECTOR]: uninstall cleanup: resetting the store failed",
    ]);
  });

  it("is idempotent and works without a secret store", async () => {
    await populate();
    const store = { wipe: vi.fn() };
    const log = vi.fn();
    await wipeExtensionData({ folder, secrets: undefined, store, log });
    await wipeExtensionData({ folder, secrets: undefined, store, log });
    expect(await readdir(folder)).toEqual(["unrelated.txt"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("removes nothing outside the folder when the folder is unknown", async () => {
    await populate();
    const secrets = { clearAll: vi.fn(async () => undefined) };
    const store = { wipe: vi.fn() };
    await wipeExtensionData({ folder: undefined, secrets, store, log: vi.fn() });
    expect(secrets.clearAll).toHaveBeenCalledTimes(1);
    expect(store.wipe).toHaveBeenCalledTimes(1);
    expect((await readdir(folder)).length).toBe(6);
  });
});
