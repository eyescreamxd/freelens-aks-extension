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

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "resolve-"));
});
afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

describe("resolveCredentials", () => {
  it("prefers the host store and deletes a stale credentials.json", async () => {
    const hostStore = {} as CredentialsLike;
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
      hostCredentials: { forExtension: () => ({}) as CredentialsLike },
      extension: {},
      safeStorage,
      folder,
      platform: "win32",
    });
    expect(await fs.readdir(folder)).toEqual(["notes.txt"]);
  });

  it("resolves to the host store even when the moved-aside files cannot be listed", async () => {
    const hostStore = {} as CredentialsLike;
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

  it("works when no stale file exists", async () => {
    const r = await resolveCredentials({
      hostCredentials: { forExtension: () => ({}) as CredentialsLike },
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
    expect(JSON.parse(await fs.readFile(path.join(folder, "credentials.json"), "utf8")).version).toBe(1);
  });

  it("reports a moved-aside fallback file through onRecovered", async () => {
    await fs.writeFile(path.join(folder, "credentials.json"), "");
    const onRecovered = vi.fn();
    const r = await resolveCredentials({ extension: {}, safeStorage, folder, platform: "win32", onRecovered });
    expect(await r.credentials.keys()).toEqual([]);
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });
});
