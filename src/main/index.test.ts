import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Common } from "@freelensapp/extensions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/ipc";
import { AksStore } from "../common/store";
import { clearOccupant } from "./handover";
import { nextActivationEpoch } from "./uninstall";

import type { CredentialsLike } from "./secret-store";

// The paths the extension derives: Freelens's user data folder and the directory of the main bundle.
const where = vi.hoisted(() => ({ userData: "", bundle: "" }));

// Electron's handlers, by channel; the stub of `Main.Ipc` registers into the same map.
const ipcHandlers = vi.hoisted(
  () =>
    ((globalThis as Record<symbol, unknown>)[Symbol.for("aks-test.ipcMain")] ??= new Map()) as Map<
      string,
      { owner: unknown; handler: (event: unknown, ...args: unknown[]) => Promise<unknown> }
    >,
);

vi.mock("electron", () => ({
  app: { getPath: (name: string) => (name === "userData" ? where.userData : "") },
  ipcMain: {
    // As Electron: one handler per channel, a second one throws.
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      if (ipcHandlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      ipcHandlers.set(channel, { owner: undefined, handler });
    },
    removeHandler: (channel: string) => void ipcHandlers.delete(channel),
  },
  safeStorage: {},
  shell: { openExternal: async () => undefined },
}));
vi.mock("./install-paths", () => ({ bundleDir: () => where.bundle }));
// Short checks, so the tests wait milliseconds rather than seconds.
vi.mock("./uninstall", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./uninstall")>()),
  UNINSTALL_CHECK_MS: 5,
  UNINSTALL_WINDOW_MS: 20,
  UNINSTALL_IDLE_CHECK_MS: 10,
}));

// A helper install the test can hold up, to keep an activation running past its binding.
const helper = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  /** Holds the self-test, which runs after the helper was copied. */
  holdSelfTest: undefined as Promise<void> | undefined,
}));
vi.mock("./self-test", async (importOriginal) => {
  const original = await importOriginal<typeof import("./self-test")>();
  return {
    ...original,
    installHelper: async (src: string, dest: string) => {
      await helper.hold;
      return original.installHelper(src, dest);
    },
    selfTestCommand: async (...args: Parameters<typeof original.selfTestCommand>) => {
      await helper.holdSelfTest;
      return original.selfTestCommand(...args);
    },
  };
});

// An AuthService the test drives: its sign-in and sign-out wait for `hold`, and the sign-in writes the MSAL cache
// through the secrets it was given, as MSAL's cache plugin does.
const fakeAuth = vi.hoisted(() => ({
  accounts: [] as Array<{ accountId: string; username: string; homeTenantId: string }>,
  hold: undefined as Promise<void> | undefined,
}));
vi.mock("./auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("./auth")>();
  class FakeAuthService {
    constructor(
      private readonly deps: {
        getOrder(): string[];
        setOrder(ids: string[]): void;
        secrets: { writeMsalCache(serialized: string): Promise<void> };
      },
    ) {}
    async accounts() {
      return fakeAuth.accounts;
    }
    async getToken(_scope: string, accountId: string, tenantId?: string): Promise<never> {
      throw new original.NeedsSignInError({ accountId, tenantId });
    }
    async addAccount() {
      await fakeAuth.hold;
      await this.deps.secrets.writeMsalCache("late");
      return { accountId: "late.t", username: "late@example", homeTenantId: "t" };
    }
    async signInTenant() {
      return undefined;
    }
    async signOut(accountId: string) {
      await fakeAuth.hold;
      this.deps.setOrder(this.deps.getOrder().filter((id) => id !== accountId));
      return { last: true };
    }
  }
  return { ...original, AuthService: FakeAuthService };
});

/** Credentials whose `isAvailable` the test settles, counting the writes. */
const creds = vi.hoisted(() => {
  const state = {
    settle: undefined as ((available: boolean) => void) | undefined,
    sets: 0,
    /** How many credential stores activations opened: one per activation that got that far. */
    made: 0,
    values: new Map<string, string>(),
    make(): CredentialsLike {
      state.made++;
      let resolveAvailable: (available: boolean) => void = () => undefined;
      const available = new Promise<boolean>((resolve) => {
        resolveAvailable = resolve;
      });
      state.settle = resolveAvailable;
      return {
        isAvailable: () => available,
        get: async (key) => state.values.get(key),
        set: async (key, value) => {
          state.sets++;
          state.values.set(key, value);
        },
        delete: async (key) => {
          state.values.delete(key);
        },
        keys: async () => [...state.values.keys()],
      };
    },
  };
  return state;
});

vi.mock("./credentials", () => ({
  resolveCredentials: async () => ({ credentials: creds.make(), source: "safeStorage" }),
}));

const { default: AksMain } = await import("./index");

/** Every request channel the extension binds: all of `IPC` but the `statusChanged` broadcast. */
const CHANNELS = Object.keys(IPC).length - 1;

let userData: string;
let folder: string;
let managedDir: string;

beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), "aks-main-"));
  folder = path.join(userData, "extension_data", "hash");
  managedDir = path.join(userData, "extensions", "freelens-aks-extension");
  where.userData = userData;
  where.bundle = path.join(managedDir, "1.0.0-0123abcd", "dist");
  await mkdir(where.bundle, { recursive: true });
  await mkdir(folder, { recursive: true });
  creds.settle = undefined;
  creds.sets = 0;
  creds.values.clear();
});

afterEach(async () => {
  // Ends every uninstall check a test left running.
  nextActivationEpoch();
  ipcHandlers.clear();
  clearOccupant();
  await rm(userData, { recursive: true, force: true });
});

const storeFile = (): string =>
  path.join(userData, "extension-store", "freelens-aks-extension", "aks-connector-store.json");

/** What an earlier activation left: the fallback credentials, a kubeconfig, the helper and the store file. */
async function populate(): Promise<void> {
  await writeFile(path.join(folder, "credentials.json"), "{}");
  await mkdir(path.join(folder, "kubeconfigs"), { recursive: true });
  await writeFile(path.join(folder, "kubeconfigs", "k.yaml"), "x");
  await mkdir(path.join(folder, "bin"), { recursive: true });
  await writeFile(path.join(folder, "bin", "helper.mjs"), "x");
  await mkdir(path.dirname(storeFile()), { recursive: true });
  await writeFile(storeFile(), "{}");
}

const newExtension = () => new AksMain({ folder } as never);
/** Settles the pending `isAvailable` of the newest credentials. */
const settleAvailable = (available: boolean): void => creds.settle?.(available);
const settled = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("AksMain uninstall cleanup", () => {
  it("does not wipe when a new activation starts while deactivation drains", async () => {
    const ext = newExtension();
    const activation = ext.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    await populate();
    await rm(managedDir, { recursive: true, force: true });

    const deactivation = ext.onDeactivate();
    // Another activation (a reinstall) starts while this one is still settling.
    nextActivationEpoch();
    settleAvailable(false);
    await deactivation;
    await activation;
    await settled(60);

    expect(existsSync(path.join(folder, "credentials.json"))).toBe(true);
    expect(await readdir(path.join(folder, "kubeconfigs"))).toEqual(["k.yaml"]);
    expect(existsSync(storeFile())).toBe(true);
  });

  it("writes nothing when deactivated while waiting for the credential store", async () => {
    const ext = newExtension();
    const activation = ext.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));

    const deactivation = ext.onDeactivate();
    settleAvailable(true);
    await deactivation;
    await activation;

    // No nonce stored, no helper installed.
    expect(creds.sets).toBe(0);
    expect(existsSync(path.join(folder, "bin"))).toBe(false);
  });

  /** Activates with the credential store unavailable: the lightest activation that still reads the folder. */
  async function activate(ext: InstanceType<typeof AksMain>): Promise<void> {
    creds.settle = undefined;
    const activation = ext.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    settleAvailable(false);
    await activation;
  }

  const everything = (): string[] => [
    path.join(folder, "credentials.json"),
    path.join(folder, "kubeconfigs"),
    path.join(folder, "bin"),
    path.join(folder, "install.json"),
    storeFile(),
  ];

  it("keeps the data while the install stays, and wipes it once the install is gone", async () => {
    const ext = newExtension();
    await activate(ext);
    await populate();
    await ext.onDeactivate();
    // Past the window, into the slow checks: a disable keeps everything.
    await settled(60);
    for (const file of everything()) expect(existsSync(file), file).toBe(true);

    await rm(managedDir, { recursive: true, force: true });
    await vi.waitFor(() => {
      for (const file of everything()) expect(existsSync(file), file).toBe(false);
    });
  });

  it("wipes the data of an unseen uninstall before the new install loads its store", async () => {
    await activate(newExtension());
    expect(existsSync(path.join(folder, "install.json"))).toBe(true);
    // Uninstalled while disabled (no instance ran), then installed again.
    await rm(managedDir, { recursive: true, force: true });
    await settled(5);
    await mkdir(where.bundle, { recursive: true });
    await populate();
    const seen: boolean[] = [];
    const load = vi.spyOn(AksStore.prototype, "loadExtension").mockImplementation(() => {
      seen.push(existsSync(path.join(folder, "kubeconfigs")), existsSync(storeFile()));
    });
    try {
      await activate(newExtension());
    } finally {
      load.mockRestore();
    }
    expect(seen).toEqual([false, false]);
    expect(existsSync(path.join(folder, "credentials.json"))).toBe(false);
    expect(existsSync(path.join(folder, "install.json"))).toBe(true);
  });

  it("neither checks nor keeps a marker for an install from a folder", async () => {
    where.bundle = path.join(userData, "src", "aks-1a2b3c4d", "dist");
    await mkdir(where.bundle, { recursive: true });
    await writeFile(path.join(folder, "install.json"), "{}");
    const ext = newExtension();
    await activate(ext);
    expect(existsSync(path.join(folder, "install.json"))).toBe(false);
    await populate();
    await ext.onDeactivate();
    await rm(path.join(userData, "src"), { recursive: true, force: true });
    await settled(60);
    expect(existsSync(path.join(folder, "kubeconfigs"))).toBe(true);
    expect(existsSync(storeFile())).toBe(true);
  });
});

describe("AksMain reinstalled while it runs", () => {
  /** Activates with the credential store unavailable, the path that binds status-only handlers. */
  async function activate(ext: InstanceType<typeof AksMain>): Promise<void> {
    creds.settle = undefined;
    const activation = ext.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    settleAvailable(false);
    await activation;
  }

  const statusHandler = () => [...ipcHandlers.entries()].find(([channel]) => channel.endsWith(`:${IPC.status}`))?.[1];

  /** What the host does after `onDeactivate` returns: removes, by name, every channel the instance registered. */
  async function hostDeactivate(ext: InstanceType<typeof AksMain>): Promise<void> {
    const names = [...ipcHandlers.entries()].filter(([, entry]) => entry.owner === ext).map(([name]) => name);
    await ext.onDeactivate();
    for (const name of names) ipcHandlers.delete(name);
  }

  it("records a failed request in the events that the diagnostics panel reads", async () => {
    const ext = newExtension();
    await activate(ext);
    const handlerOf = (channel: string) =>
      [...ipcHandlers.entries()].find(([name]) => name.endsWith(`:${channel}`))?.[1].handler;
    await expect(handlerOf(IPC.addAccount)?.({})).resolves.toMatchObject({ ok: false });
    const events = (await handlerOf(IPC.events)?.({})) as { ok: true; value: Array<{ message: string }> };
    expect(events.value[0].message).toBe("[AKS-CONNECTOR]: add-account failed: Secure storage is unavailable");
    await hostDeactivate(ext);
  });

  it("logs a helper that was installed but failed its self-test", async () => {
    await writeFile(path.join(where.bundle, "helper.mjs"), "process.exit(3);\n");
    const warn = vi.mocked(Common.logger.warn);
    warn.mockClear();
    const ext = newExtension();
    await activate(ext);
    await vi.waitFor(async () =>
      expect(await statusHandler()?.handler({})).toMatchObject({ ok: true, value: { helper: "failed" } }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("the exec helper failed its self-test"));
    await hostDeactivate(ext);
  });

  it("takes over the channels of a previous instance the host never deactivated", async () => {
    const stale = newExtension();
    await activate(stale);
    const staleStatus = statusHandler();
    expect(staleStatus?.owner).toBe(stale);

    // The host removed the stale instance while it was activating, so it never deactivates it.
    const current = newExtension();
    await activate(current);

    expect(statusHandler()?.owner).toBe(current);
    expect(ipcHandlers.size).toBe(CHANNELS);
    // The stale instance answers nothing any more, through a handler someone may still hold.
    await expect(staleStatus?.handler({})).resolves.toEqual({ ok: false, error: "The AKS connector is stopping" });
    await expect(statusHandler()?.handler({})).resolves.toMatchObject({ ok: true });
  });

  it("waits for a previous instance the host is deactivating, so its teardown does not remove the new handlers", async () => {
    // The old instance is still installing its helper, after binding, so its deactivation waits for that.
    let release: () => void = () => undefined;
    helper.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = newExtension();
    creds.settle = undefined;
    const oldActivation = old.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    settleAvailable(false);
    await vi.waitFor(() => expect(ipcHandlers.size).toBe(CHANNELS));

    // The host loads the new build without waiting for the old one's teardown.
    const teardown = hostDeactivate(old);
    helper.hold = undefined;
    const current = newExtension();
    const activation = activate(current);
    await settled(50);
    release();
    await Promise.all([teardown, oldActivation, activation]);

    expect(ipcHandlers.size).toBe(CHANNELS);
    expect(statusHandler()?.owner).toBe(current);
  });

  it("reads nothing until a previous instance the host is deactivating has stopped", async () => {
    let release: () => void = () => undefined;
    helper.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = newExtension();
    creds.settle = undefined;
    const oldActivation = old.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    settleAvailable(false);
    await vi.waitFor(() => expect(ipcHandlers.size).toBe(CHANNELS));
    const teardown = hostDeactivate(old);
    helper.hold = undefined;

    const opened = creds.made;
    creds.settle = undefined;
    const current = newExtension();
    const activation = current.onActivate();
    await settled(50);
    // The old instance is still draining: the new one has not opened its credentials yet.
    expect(creds.made).toBe(opened);

    release();
    await Promise.all([teardown, oldActivation]);
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    expect(creds.made).toBe(opened + 1);
    settleAvailable(false);
    await activation;
    expect(statusHandler()?.owner).toBe(current);
  });

  it("broadcasts nothing from an activation stopped while it checked its helper", async () => {
    const broadcasts = (globalThis as Record<symbol, unknown>)[Symbol.for("aks-test.ipcBroadcasts")] as Array<{
      owner: unknown;
    }>;
    let release: () => void = () => undefined;
    helper.holdSelfTest = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await writeFile(path.join(where.bundle, "helper.mjs"), "export {};");
      const ext = newExtension();
      creds.settle = undefined;
      const activation = ext.onActivate();
      await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
      settleAvailable(false);
      await vi.waitFor(() => expect(ipcHandlers.size).toBe(CHANNELS));
      await settled(20);
      const deactivation = ext.onDeactivate();
      const before = broadcasts.filter((b) => b.owner === ext).length;
      release();
      await Promise.all([activation, deactivation]);
      expect(broadcasts.filter((b) => b.owner === ext).length).toBe(before);
    } finally {
      helper.holdSelfTest = undefined;
    }
  });

  it("does not start a build whose files were replaced, and the new build then starts", async () => {
    const first = newExtension();
    await activate(first);
    await hostDeactivate(first);
    const oldBundle = where.bundle;
    // The host deleted the superseded build, then enabled it again from memory before swapping in the new one.
    await rm(path.dirname(oldBundle), { recursive: true, force: true });
    const stale = newExtension();
    await stale.onActivate();
    expect(ipcHandlers.size).toBe(0);
    expect(existsSync(path.join(folder, "bin"))).toBe(false);
    await stale.onDeactivate();

    where.bundle = path.join(managedDir, "1.0.0-4567cdef", "dist");
    await mkdir(where.bundle, { recursive: true });
    const current = newExtension();
    await activate(current);
    expect(statusHandler()?.owner).toBe(current);
  });
});

describe("AksMain writes around a deactivation", () => {
  const ACCOUNT = { accountId: "a.t", username: "a@example", homeTenantId: "t" };

  beforeEach(() => {
    fakeAuth.accounts = [ACCOUNT];
    fakeAuth.hold = undefined;
    // No network: ARM and Entra calls fail at once.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("no network in tests");
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Activates with the credential store available, up to the catalog. */
  async function activateAvailable(ext: InstanceType<typeof AksMain>): Promise<void> {
    creds.settle = undefined;
    const activation = ext.onActivate();
    await vi.waitFor(() => expect(creds.settle).toBeTypeOf("function"));
    settleAvailable(true);
    await activation;
  }

  const handlerOf = (channel: string) =>
    [...ipcHandlers.entries()].find(([name]) => name.endsWith(`:${channel}`))?.[1].handler;

  const holdAuth = (): (() => void) => {
    let release: () => void = () => undefined;
    fakeAuth.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  };

  it("keeps the store writes of a sign-out the deactivation waits for", async () => {
    const order = vi.spyOn(AksStore.prototype, "setAccountOrder");
    const clusters = vi.spyOn(AksStore.prototype, "setClusters");
    const ext = newExtension();
    await activateAvailable(ext);
    order.mockClear();
    clusters.mockClear();

    const release = holdAuth();
    const signOut = handlerOf(IPC.signOut)?.({}, ACCOUNT.accountId);
    await settled(20);
    const deactivation = ext.onDeactivate();
    await settled(20);
    release();
    await expect(signOut).resolves.toMatchObject({ ok: true });
    await deactivation;

    expect(order).toHaveBeenCalledWith([]);
    expect(clusters).toHaveBeenCalledWith({});
  });

  it("writes no secret for a browser sign-in that finishes after the deactivation", async () => {
    const ext = newExtension();
    await activateAvailable(ext);

    const release = holdAuth();
    const adding = handlerOf(IPC.addAccount)?.({});
    await settled(20);
    await ext.onDeactivate();
    const sets = creds.sets;
    const stored = new Map(creds.values);
    release();
    await adding;
    await settled(20);

    expect(creds.sets).toBe(sets);
    expect(creds.values).toEqual(stored);
  });
});
