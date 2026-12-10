import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCredentials } from "./credentials";
import { SafeStorageCredentials, type SafeStorageLike } from "./safe-storage-credentials";

import type { CredentialsLike } from "./secret-store";

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (p) => Buffer.from(p),
  decryptString: (b) => b.toString(),
};

/** A host store with nothing in it. */
const emptyHost = (): CredentialsLike => ({
  isAvailable: async () => true,
  get: async () => undefined,
  set: async () => undefined,
  delete: async () => undefined,
  keys: async () => [],
});

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "resolve-"));
});
afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

describe("resolveCredentials", () => {
  it("prefers the host store and deletes a stale credentials.json", async () => {
    const hostStore = emptyHost();
    const extension = {};
    const forExtension = vi.fn(() => hostStore);
    await fs.writeFile(path.join(folder, "credentials.json"), "{}");
    const r = await resolveCredentials({
      hostCredentials: { forExtension },
      extension,
      safeStorage,
      folder,
      platform: "win32",
    });
    expect(r).toEqual({ credentials: hostStore, source: "host" });
    expect(forExtension).toHaveBeenCalledWith(extension);
    await expect(fs.access(path.join(folder, "credentials.json"))).rejects.toThrow();
  });

  it("deletes moved-aside fallback files too when the host store wins", async () => {
    await fs.writeFile(path.join(folder, "credentials.json.unreadable-20261117T102030456Z"), "enc");
    await fs.writeFile(path.join(folder, ".credentials.0123456789abcdef.tmp"), "enc");
    await fs.writeFile(path.join(folder, "notes.txt"), "kept");
    await resolveCredentials({
      hostCredentials: { forExtension: emptyHost },
      extension: {},
      safeStorage,
      folder,
      platform: "win32",
    });
    expect(await fs.readdir(folder)).toEqual(["notes.txt"]);
  });

  it("resolves to the host store even when the moved-aside files cannot be listed", async () => {
    const hostStore = emptyHost();
    const spy = vi
      .spyOn(fs, "readdir")
      .mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
    try {
      const r = await resolveCredentials({
        hostCredentials: { forExtension: () => hostStore },
        extension: {},
        safeStorage,
        folder,
        platform: "win32",
      });
      expect(r).toEqual({ credentials: hostStore, source: "host" });
    } finally {
      spy.mockRestore();
    }
  });

  describe("switching back to the host store", () => {
    const hostWith = (initial: Record<string, string>, available = true) => {
      const data = new Map(Object.entries(initial));
      const store: CredentialsLike = {
        isAvailable: async () => available,
        get: async (k) => data.get(k),
        set: async (k, v) => {
          data.set(k, v);
        },
        delete: async (k) => {
          data.delete(k);
        },
        keys: async () => [...data.keys()],
      };
      return { store, data };
    };
    const resolveWith = (store: CredentialsLike) =>
      resolveCredentials({
        hostCredentials: { forExtension: () => store },
        extension: {},
        safeStorage,
        folder,
        platform: "win32",
      });

    for (const name of [
      "credentials.json",
      "credentials.json.unreadable-20261117T102030456Z",
      ".credentials.0123456789abcdef.tmp",
    ]) {
      it(`clears the host store first when ${name} exists`, async () => {
        await fs.writeFile(path.join(folder, name), "enc");
        const { store, data } = hostWith({ "msal.cache.0": "stale", "helper.nonce": "old" });
        expect((await resolveWith(store)).source).toBe("host");
        expect(data.size).toBe(0);
        expect(await fs.readdir(folder)).toEqual([]);
      });
    }

    it("keeps the host store when no fallback file exists", async () => {
      const { store, data } = hostWith({ "msal.cache.0": "current" });
      await resolveWith(store);
      expect([...data.keys()]).toEqual(["msal.cache.0"]);
    });

    it("keeps the fallback file and fails with a fixed error when the host store cannot be cleared", async () => {
      await fs.writeFile(path.join(folder, "credentials.json"), "enc");
      const { store } = hostWith({ k: "v" });
      store.delete = async () => {
        throw new Error("keychain SECRET");
      };
      await expect(resolveWith(store)).rejects.toThrow(/^Could not clear the host credential store$/);
      expect(await fs.readdir(folder)).toEqual(["credentials.json"]);
    });

    it("keeps the fallback files while the host store is unavailable, and clears it once it is available", async () => {
      const files = [
        "credentials.json",
        "credentials.json.unreadable-20261117T102030456Z",
        ".credentials.0123456789abcdef.tmp",
      ];
      for (const name of files) await fs.writeFile(path.join(folder, name), "enc");
      const { store, data } = hostWith({ "msal.cache.0": "stale" }, false);
      const deleteSpy = vi.spyOn(store, "delete");
      expect((await resolveWith(store)).source).toBe("host");
      expect((await fs.readdir(folder)).sort()).toEqual([...files].sort());
      expect(deleteSpy).not.toHaveBeenCalled();

      store.isAvailable = async () => true;
      await resolveWith(store);
      expect(data.size).toBe(0);
      expect(await fs.readdir(folder)).toEqual([]);
    });
  });

  it("works when no stale file exists", async () => {
    const r = await resolveCredentials({
      hostCredentials: { forExtension: emptyHost },
      extension: {},
      safeStorage,
      folder,
      platform: "win32",
    });
    expect(r.source).toBe("host");
  });

  it("falls back to safeStorage in <folder>/credentials.json", async () => {
    for (const hostCredentials of [undefined, {} as never]) {
      const r = await resolveCredentials({ hostCredentials, extension: {}, safeStorage, folder, platform: "win32" });
      expect(r.source).toBe("safeStorage");
      expect(r.credentials).toBeInstanceOf(SafeStorageCredentials);
    }
    const r = await resolveCredentials({ extension: {}, safeStorage, folder, platform: "win32" });
    await r.credentials.set("k", "v");
    expect(JSON.parse(await fs.readFile(path.join(folder, "credentials.json"), "utf8")).version).toBe(2);
  });

  it("reports a moved-aside fallback file through onRecovered", async () => {
    await fs.writeFile(path.join(folder, "credentials.json"), "");
    const onRecovered = vi.fn();
    const r = await resolveCredentials({ extension: {}, safeStorage, folder, platform: "win32", onRecovered });
    expect(await r.credentials.keys()).toEqual([]);
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });
});
