import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activationEpoch,
  checkReinstall,
  type InstallIdentity,
  installPresence,
  managedInstallDirectory,
  nextActivationEpoch,
  type ReinstallCheckDeps,
  readInstallIdentity,
  reinstallMessage,
  type UninstallWatchDeps,
  type WipeDeps,
  type WipeOutcome,
  wasReinstalled,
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
    slowIntervalMs: 5_000,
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

  it("goes on checking every 5 s after the window, and wipes when the install goes later", async () => {
    let now = 0;
    const deps = harness([true], {
      now: () => now,
      installed: vi.fn(async () => now < 30_000),
      sleep: vi.fn(async (ms: number) => {
        now += ms;
      }),
    });
    await expect(watchForUninstall(deps)).resolves.toBe("wiped");
    expect(deps.wipe).toHaveBeenCalledTimes(1);
    const sleeps = vi.mocked(deps.sleep).mock.calls.map(([ms]) => ms);
    // 20 sleeps of 500 ms fill the window, then 5 s ones until the 30th second.
    expect(sleeps.slice(0, 20).every((ms) => ms === 500)).toBe(true);
    expect(sleeps.slice(20)).toEqual([5_000, 5_000, 5_000, 5_000]);
    expect(now).toBe(30_000);
  });

  it("stops without wiping when the install stays until another activation starts", async () => {
    let now = 0;
    const deps = harness([true], {
      now: () => now,
      current: vi.fn(() => now < 60_000),
      sleep: vi.fn(async (ms: number) => {
        now += ms;
      }),
    });
    await expect(watchForUninstall(deps)).resolves.toBe("superseded");
    expect(deps.wipe).not.toHaveBeenCalled();
    expect(now).toBe(60_000);
  });

  it("counts a probe that fails as an install that is there", async () => {
    let now = 0;
    const deps = harness([new Error("EACCES")], {
      now: () => now,
      current: vi.fn(() => now < 20_000),
      sleep: vi.fn(async (ms: number) => {
        now += ms;
      }),
    });
    await expect(watchForUninstall(deps)).resolves.toBe("superseded");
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

describe("wipeExtensionData", () => {
  let folder: string;
  let storeFile: string;
  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "aks-wipe-"));
    storeFile = path.join(folder, "extension-store", "aks-connector-store.json");
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  async function populate(): Promise<void> {
    await writeFile(path.join(folder, "credentials.json"), "{}");
    await writeFile(path.join(folder, "credentials.json.unreadable-20261117T000000000Z"), "{}");
    await writeFile(path.join(folder, ".credentials.0123456789abcdef.tmp"), "{}");
    await writeFile(path.join(folder, "install.json"), "{}");
    await mkdir(path.join(folder, "kubeconfigs", "t"), { recursive: true });
    await writeFile(path.join(folder, "kubeconfigs", "t", "k.yaml"), "x");
    await mkdir(path.join(folder, "bin"));
    await writeFile(path.join(folder, "bin", "helper.mjs"), "x");
    await writeFile(path.join(folder, "unrelated.txt"), "keep");
    await mkdir(path.dirname(storeFile));
    await writeFile(storeFile, JSON.stringify({ endpointId: "0123456789abcdef", lastRefresh: "2026-11-17T00:00:00Z" }));
  }

  const deps = (overrides: Partial<WipeDeps> = {}): WipeDeps => ({
    folder,
    secrets: { clearAll: vi.fn(async () => undefined) },
    storeFile,
    current: () => true,
    log: vi.fn(),
    ...overrides,
  });

  it("clears the secrets, removes the extension's files and the store file", async () => {
    await populate();
    const d = deps();
    await expect(wipeExtensionData(d)).resolves.toBe("done");
    expect(d.secrets?.clearAll).toHaveBeenCalledTimes(1);
    expect((await readdir(folder)).sort()).toEqual(["extension-store", "unrelated.txt"]);
    // The host writes the model key by key and never deletes one: the file itself has to go.
    expect(await readdir(path.dirname(storeFile))).toEqual([]);
    expect(d.log).not.toHaveBeenCalled();
  });

  it("goes on after a step fails, logs a fixed message and reports the failure", async () => {
    await populate();
    const d = deps({ secrets: { clearAll: vi.fn(async () => Promise.reject(new Error(`secret ${folder}`))) } });
    await expect(wipeExtensionData(d)).resolves.toBe("failed");
    expect((await readdir(folder)).sort()).toEqual(["extension-store", "unrelated.txt"]);
    expect(await readdir(path.dirname(storeFile))).toEqual([]);
    expect(vi.mocked(d.log).mock.calls).toEqual([["[AKS-CONNECTOR]: uninstall cleanup: clearing the secrets failed"]]);
  });

  it("stops before the next step once another activation started", async () => {
    await populate();
    let current = true;
    const d = deps({
      current: () => current,
      secrets: {
        clearAll: vi.fn(async () => {
          current = false;
        }),
      },
    });
    await expect(wipeExtensionData(d)).resolves.toBe("superseded");
    const left = await readdir(folder);
    expect(left).toEqual(expect.arrayContaining(["kubeconfigs", "bin", "credentials.json"]));
    expect(await readdir(path.dirname(storeFile))).toEqual(["aks-connector-store.json"]);
  });

  it("is idempotent and works without a secret store", async () => {
    await populate();
    await expect(wipeExtensionData(deps({ secrets: undefined }))).resolves.toBe("done");
    const d = deps({ secrets: undefined });
    await expect(wipeExtensionData(d)).resolves.toBe("done");
    expect((await readdir(folder)).sort()).toEqual(["extension-store", "unrelated.txt"]);
    expect(d.log).not.toHaveBeenCalled();
  });

  it("removes nothing in the folder when the folder is unknown", async () => {
    await populate();
    const d = deps({ folder: undefined });
    await expect(wipeExtensionData(d)).resolves.toBe("done");
    expect(d.secrets?.clearAll).toHaveBeenCalledTimes(1);
    expect((await readdir(folder)).length).toBe(8);
  });
});

describe("wasReinstalled", () => {
  const dir = path.resolve("root", "name");
  const id = (ino: string, birthtimeNs: string, at = dir): InstallIdentity => ({ dir: at, ino, birthtimeNs });

  it("is true when a known field differs", () => {
    expect(wasReinstalled(id("1", "10"), id("2", "10"))).toBe(true);
    expect(wasReinstalled(id("0", "10"), id("0", "20"))).toBe(true);
  });

  it("is false for the same identity, for unknown fields and for another directory", () => {
    expect(wasReinstalled(id("1", "10"), id("1", "10"))).toBe(false);
    expect(wasReinstalled(id("0", "0"), id("0", "0"))).toBe(false);
    expect(wasReinstalled(id("1", "0"), id("0", "20"))).toBe(false);
    expect(wasReinstalled(id("1", "10", path.resolve("other")), id("2", "20"))).toBe(false);
  });
});

describe("readInstallIdentity", () => {
  it("reads the inode and the creation time of a directory as strings", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aks-identity-"));
    try {
      const identity = await readInstallIdentity(dir);
      expect(identity?.dir).toBe(dir);
      expect(identity?.ino).toMatch(/^\d+$/);
      expect(identity?.birthtimeNs).toMatch(/^\d+$/);
      await expect(readInstallIdentity(path.join(dir, "missing"))).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("checkReinstall", () => {
  let folder: string;
  let markerFile: string;
  const managedDir = path.resolve("root", "extensions", "name");
  const identity = (ino: string, birthtimeNs = "10", dir = managedDir): InstallIdentity => ({ dir, ino, birthtimeNs });

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "aks-marker-"));
    markerFile = path.join(folder, "install.json");
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const marker = async (): Promise<unknown> => JSON.parse(await readFile(markerFile, "utf8"));
  const deps = (
    current: InstallIdentity | undefined,
    overrides: Partial<ReinstallCheckDeps> = {},
  ): ReinstallCheckDeps => ({
    markerFile,
    managedDir,
    identity: vi.fn(async () => current),
    wipe: vi.fn(async (): Promise<WipeOutcome> => "done"),
    log: vi.fn(),
    ...overrides,
  });

  it("records the identity when there is no marker, and wipes nothing", async () => {
    const d = deps(identity("1"));
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(d.wipe).not.toHaveBeenCalled();
    expect(await marker()).toEqual(identity("1"));
  });

  it.each(["superseded", "failed"] as const)(
    "keeps the old marker after a %s wipe, so the next activation wipes again",
    async (wipeOutcome) => {
      await writeFile(markerFile, JSON.stringify(identity("1")));
      const d = deps(identity("2"), { wipe: vi.fn(async (): Promise<WipeOutcome> => wipeOutcome) });
      await expect(checkReinstall(d)).resolves.toBe("wipe-incomplete");
      expect(await marker()).toEqual(identity("1"));
    },
  );

  it("puts the old marker back when an incomplete wipe already removed it", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const wipe = vi.fn(async (): Promise<WipeOutcome> => {
      await rm(markerFile, { force: true });
      return "failed";
    });
    await expect(checkReinstall(deps(identity("2"), { wipe }))).resolves.toBe("wipe-incomplete");
    expect(await marker()).toEqual(identity("1"));
  });

  it("wipes nothing for the same identity", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const d = deps(identity("1"));
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(d.wipe).not.toHaveBeenCalled();
  });

  it("wipes when the directory was created again, then records the new identity", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const d = deps(identity("2"));
    await expect(checkReinstall(d)).resolves.toBe("wiped");
    expect(d.wipe).toHaveBeenCalledTimes(1);
    expect(await marker()).toEqual(identity("2"));
  });

  it("wipes on a different creation time when the inode is unknown", async () => {
    await writeFile(markerFile, JSON.stringify(identity("0", "10")));
    const d = deps(identity("0", "20"));
    await expect(checkReinstall(d)).resolves.toBe("wiped");
  });

  it("wipes nothing when neither field is known", async () => {
    await writeFile(markerFile, JSON.stringify(identity("0", "0")));
    const d = deps(identity("0", "0"));
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(d.wipe).not.toHaveBeenCalled();
  });

  it("wipes nothing for a marker of another directory, and records the current one", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1", "10", path.resolve("elsewhere"))));
    const d = deps(identity("2"));
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(d.wipe).not.toHaveBeenCalled();
    expect(await marker()).toEqual(identity("2"));
  });

  it("wipes nothing for a marker that is not JSON", async () => {
    await writeFile(markerFile, "{not json");
    const d = deps(identity("2"));
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(d.wipe).not.toHaveBeenCalled();
  });

  it("never rejects when the wipe does, and keeps the old identity so the next start wipes again", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const d = deps(identity("2"), { wipe: vi.fn(async () => Promise.reject(new Error("boom"))) });
    await expect(checkReinstall(d)).resolves.toBe("wipe-incomplete");
    expect(await marker()).toEqual(identity("1"));
  });

  it("removes the marker of a folder install", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const d = deps(identity("2"), { managedDir: undefined });
    await expect(checkReinstall(d)).resolves.toBe("cleared");
    expect(d.wipe).not.toHaveBeenCalled();
    expect(existsSync(markerFile)).toBe(false);
  });

  it("does nothing when the identity cannot be read", async () => {
    await writeFile(markerFile, JSON.stringify(identity("1")));
    const d = deps(undefined);
    await expect(checkReinstall(d)).resolves.toBe("unknown");
    expect(d.wipe).not.toHaveBeenCalled();
    expect(await marker()).toEqual(identity("1"));
  });

  it("logs a fixed warning when the marker cannot be written", async () => {
    const d = deps(identity("1"), { markerFile: path.join(folder, "missing", "install.json") });
    await expect(checkReinstall(d)).resolves.toBe("recorded");
    expect(vi.mocked(d.log).mock.calls).toEqual([["[AKS-CONNECTOR]: could not record the install marker"]]);
  });
});

describe("reinstallMessage", () => {
  it("reports a removal only when every step succeeded, warns on a failure and says nothing when superseded", () => {
    expect(reinstallMessage("done")).toEqual({
      level: "info",
      message: "[AKS-CONNECTOR]: data left by an earlier uninstall was removed",
    });
    expect(reinstallMessage("failed")).toEqual({
      level: "warn",
      message: "[AKS-CONNECTOR]: data left by an earlier uninstall could not all be removed",
    });
    expect(reinstallMessage("superseded")).toBeUndefined();
  });
});
