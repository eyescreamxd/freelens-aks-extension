import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextActivationEpoch } from "./uninstall";

import type { CredentialsLike } from "./secret-store";

// The paths the extension derives: Freelens's user data folder and the directory of the main bundle.
const where = vi.hoisted(() => ({ userData: "", bundle: "" }));

vi.mock("electron", () => ({
  app: { getPath: (name: string) => (name === "userData" ? where.userData : "") },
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

/** Credentials whose `isAvailable` the test settles, counting the writes. */
const creds = vi.hoisted(() => {
  const state = {
    settle: undefined as ((available: boolean) => void) | undefined,
    sets: 0,
    values: new Map<string, string>(),
    make(): CredentialsLike {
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
    creds.settle?.(false);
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
    creds.settle?.(true);
    await deactivation;
    await activation;

    // No nonce stored, no helper installed.
    expect(creds.sets).toBe(0);
    expect(existsSync(path.join(folder, "bin"))).toBe(false);
  });
});
