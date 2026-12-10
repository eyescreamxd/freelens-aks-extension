import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINUX_BACKENDS, SafeStorageCredentials, type SafeStorageLike } from "./safe-storage-credentials";

const PREFIX = "enc:";

function fakeSafeStorage(overrides: Partial<SafeStorageLike> = {}): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(PREFIX + [...plain].reverse().join(""), "utf8"),
    decryptString: (enc) => [...enc.toString("utf8").slice(PREFIX.length)].reverse().join(""),
    ...overrides,
  };
}

let dir: string;
let filePath: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "creds-"));
  filePath = path.join(dir, "sub", "credentials.json");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const make = (safeStorage = fakeSafeStorage(), platform: NodeJS.Platform = "win32") =>
  new SafeStorageCredentials({ safeStorage, filePath, platform });

describe("SafeStorageCredentials", () => {
  it("round-trips a value and never stores plaintext", async () => {
    const c = make();
    await c.set("a.key", "super-secret-value");
    expect(await c.get("a.key")).toBe("super-secret-value");
    const raw = await fs.readFile(filePath, "utf8");
    expect(raw).not.toContain("super-secret-value");
    expect(JSON.parse(raw).version).toBe(2);
  });

  it.skipIf(process.platform === "win32")("uses 0600 file and 0700 directory", async () => {
    const c = make();
    await c.set("k", "v");
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(filePath))).mode & 0o777).toBe(0o700);
  });

  it("returns undefined for a missing key and empty keys for a missing file", async () => {
    const c = make();
    expect(await c.get("nope")).toBeUndefined();
    expect(await c.keys()).toEqual([]);
  });

  it("keys() is sorted and delete of a missing key is fine", async () => {
    const c = make();
    await c.set("b", "1");
    await c.set("a", "2");
    await c.set("c", "3");
    expect(await c.keys()).toEqual(["a", "b", "c"]);
    await c.delete("b");
    await c.delete("zzz");
    expect(await c.keys()).toEqual(["a", "c"]);
  });

  it("rejects invalid keys and oversized values with TypeError, without leaking them", async () => {
    const c = make();
    await expect(c.set("bad key!", "v")).rejects.toBeInstanceOf(TypeError);
    await expect(c.set("", "v")).rejects.toBeInstanceOf(TypeError);
    await expect(c.set("k".repeat(129), "v")).rejects.toBeInstanceOf(TypeError);
    await expect(c.get("bad key!")).rejects.toBeInstanceOf(TypeError);
    await expect(c.delete("bad key!")).rejects.toBeInstanceOf(TypeError);
    const err = await c.set("ok", "x".repeat(65537)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).not.toContain("xxxx");
    const err2 = await c.set("bad key!", "zq-secret").catch((e: unknown) => e);
    expect((err2 as Error).message).not.toContain("bad key!");
    expect((err2 as Error).message).not.toContain("zq-secret");
    await expect(c.set("ok", "é".repeat(32768))).resolves.toBeUndefined();
    await expect(c.set("ok", "é".repeat(32769))).rejects.toBeInstanceOf(TypeError);
  });

  describe("isAvailable", () => {
    it("is false when encryption is unavailable and other methods reject", async () => {
      const c = make(fakeSafeStorage({ isEncryptionAvailable: () => false }));
      expect(await c.isAvailable()).toBe(false);
      await expect(c.set("k", "v")).rejects.toThrow();
      await expect(c.get("k")).rejects.toThrow();
      await expect(c.delete("k")).rejects.toThrow();
      await expect(c.keys()).rejects.toThrow();
    });

    it("on linux requires a known backend (fail closed)", async () => {
      const basic = fakeSafeStorage({ getSelectedStorageBackend: () => "basic_text" });
      expect(await make(basic, "linux").isAvailable()).toBe(false);
      expect(await make(fakeSafeStorage(), "linux").isAvailable()).toBe(false);
      const throwing = fakeSafeStorage({
        getSelectedStorageBackend: () => {
          throw new Error("x");
        },
      });
      expect(await make(throwing, "linux").isAvailable()).toBe(false);
      for (const b of LINUX_BACKENDS) {
        expect(await make(fakeSafeStorage({ getSelectedStorageBackend: () => b }), "linux").isAvailable()).toBe(true);
      }
    });

    it("on darwin does not consult the backend", async () => {
      expect(await make(fakeSafeStorage(), "darwin").isAvailable()).toBe(true);
    });
  });

  it("serializes 20 concurrent sets", async () => {
    const c = make();
    await Promise.all(Array.from({ length: 20 }, (_, i) => c.set(`k${i}`, `v${i}`)));
    expect((await c.keys()).length).toBe(20);
    for (let i = 0; i < 20; i++) expect(await c.get(`k${i}`)).toBe(`v${i}`);
    expect(await fs.readdir(path.dirname(filePath))).toEqual(["credentials.json"]);
  });

  it("does not wedge after a rejected operation", async () => {
    const c = make();
    await expect(c.set("bad key", "v")).rejects.toThrow();
    await c.set("k", "v");
    expect(await c.get("k")).toBe("v");
  });

  it("rejects without leaking when encryption fails", async () => {
    let fail = false;
    const c = make(
      fakeSafeStorage({
        encryptString: (p) => {
          if (fail) throw new Error("boom-secret");
          return Buffer.from(p);
        },
      }),
    );
    await c.set("k", "v");
    fail = true;
    const err = await c.set("k2", "v2").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("v2");
    expect((err as Error).message).not.toContain("boom-secret");
    expect(await fs.readdir(path.dirname(filePath))).toEqual(["credentials.json"]);
  });

  it("removes the temp file and rethrows a constant error when the rename fails", async () => {
    const c = make();
    await c.set("k", "v");
    const before = await fs.readFile(filePath, "utf8");
    const spy = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk-secret-path"));
    try {
      const err = await c.set("k2", "v2").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("Could not write the credentials file");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readdir(path.dirname(filePath))).toEqual(["credentials.json"]);
    expect(await fs.readFile(filePath, "utf8")).toBe(before);
    await c.set("k3", "v3");
    expect(await c.keys()).toEqual(["k", "k3"]);
  });

  it("binds each ciphertext to its key: a value moved to another key does not decrypt", async () => {
    const c = make();
    await c.set("admin.a", "secret-a");
    await c.set("admin.b", "secret-b");
    const file = JSON.parse(await fs.readFile(filePath, "utf8"));
    file.values["admin.b"] = file.values["admin.a"];
    await fs.writeFile(filePath, JSON.stringify(file));
    const onRecovered = vi.fn();
    const reader = new SafeStorageCredentials({
      safeStorage: fakeSafeStorage(),
      filePath,
      platform: "win32",
      onRecovered,
    });
    await expect(reader.get("admin.b")).resolves.toBeUndefined();
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(await reader.keys()).toEqual([]);
  });

  it("removes moved-aside copies after the next successful write", async () => {
    const dirPath = path.dirname(filePath);
    await fs.mkdir(dirPath, { recursive: true });
    await fs.writeFile(filePath, "{not json");
    const c = make();
    expect(await c.keys()).toEqual([]);
    expect((await fs.readdir(dirPath)).some((n) => n.startsWith("credentials.json.unreadable-"))).toBe(true);
    await c.set("k", "v");
    expect(await fs.readdir(dirPath)).toEqual(["credentials.json"]);
  });

  it("stores a key named __proto__ as a plain key", async () => {
    const c = make();
    await c.set("__proto__", "v");
    expect(await c.keys()).toEqual(["__proto__"]);
    expect(await make().get("__proto__")).toBe("v");
    await c.delete("__proto__");
    expect(await c.keys()).toEqual([]);
  });

  it("creates no directory or file when storage is unavailable", async () => {
    const c = make(fakeSafeStorage({ isEncryptionAvailable: () => false }));
    await expect(c.set("k", "v")).rejects.toThrow();
    await expect(fs.stat(path.dirname(filePath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("flushes the new file to disk before renaming it into place", async () => {
    const c = make();
    const order: string[] = [];
    const open = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        order.push("sync");
        return sync();
      };
      return handle;
    });
    const rename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      order.push("rename");
      return rename(from, to);
    });
    try {
      await c.set("k", "v");
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }
    expect(order).toEqual(["sync", "rename"]);
    expect(await c.get("k")).toBe("v");
  });

  describe("unreadable file", () => {
    const NOW = new Date("2026-11-17T10:20:30.456Z");
    const ASIDE = "credentials.json.unreadable-20261117T102030456Z";
    const makeRecovering = (safeStorage = fakeSafeStorage()) => {
      const onRecovered = vi.fn();
      const c = new SafeStorageCredentials({ safeStorage, filePath, platform: "win32", now: () => NOW, onRecovered });
      return { c, onRecovered };
    };

    const cases: Record<string, string> = {
      "zero-length": "",
      "bad json": "{not json SECRETTEXT",
      "wrong version": JSON.stringify({ version: 1, values: {} }),
      "non-string value": JSON.stringify({ version: 2, values: { k: 5 } }),
      "missing values": JSON.stringify({ version: 2 }),
    };
    it("purgeQuarantine removes moved-aside files and keeps everything else", async () => {
      const dirPath = path.dirname(filePath);
      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(filePath, "{not json");
      const { c } = makeRecovering();
      expect(await c.keys()).toEqual([]);
      await fs.writeFile(path.join(dirPath, "credentials.json.unreadable-20200101T000000000Z"), "older");
      await fs.writeFile(path.join(dirPath, "other.json"), "kept");
      await c.set("k", "v");
      await c.purgeQuarantine();
      expect((await fs.readdir(dirPath)).sort()).toEqual(["credentials.json", "other.json"]);
      expect(await c.get("k")).toBe("v");
    });

    it("purgeQuarantine removes write temps left by an interrupted write", async () => {
      const dirPath = path.dirname(filePath);
      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(path.join(dirPath, ".credentials.0123456789abcdef.tmp"), "enc-residue");
      await fs.writeFile(path.join(dirPath, ".credentials.notahexname.tmp"), "kept");
      await make().purgeQuarantine();
      expect(await fs.readdir(dirPath)).toEqual([".credentials.notahexname.tmp"]);
    });

    it("sweeps stale write temps before the first write of an instance", async () => {
      const dirPath = path.dirname(filePath);
      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(path.join(dirPath, ".credentials.fedcba9876543210.tmp"), "enc-residue");
      const c = make();
      await c.set("k", "v");
      expect(await fs.readdir(dirPath)).toEqual(["credentials.json"]);
      // A later residue (another instance) is left to the next instance or purge: this one sweeps once.
      await fs.writeFile(path.join(dirPath, ".credentials.0000000000000000.tmp"), "x");
      await c.set("k2", "v2");
      expect((await fs.readdir(dirPath)).sort()).toEqual([".credentials.0000000000000000.tmp", "credentials.json"]);
    });

    it("purgeQuarantine works when the folder does not exist", async () => {
      await expect(make().purgeQuarantine()).resolves.toBeUndefined();
    });

    for (const [name, content] of Object.entries(cases)) {
      it(`moves the file aside and starts empty: ${name}`, async () => {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, content);
        const { c, onRecovered } = makeRecovering();
        expect(await c.keys()).toEqual([]);
        expect(await c.get("k")).toBeUndefined();
        expect(onRecovered).toHaveBeenCalledTimes(1);
        expect((await fs.readdir(path.dirname(filePath))).sort()).toEqual([ASIDE]);
        expect(await fs.readFile(path.join(path.dirname(filePath), ASIDE), "utf8")).toBe(content);
        await c.set("k", "v");
        expect(await c.get("k")).toBe("v");
      });
    }

    it.skipIf(process.platform === "win32")("keeps the moved-aside file at 0600", async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "", { mode: 0o644 });
      const { c } = makeRecovering();
      await c.keys();
      expect((await fs.stat(path.join(path.dirname(filePath), ASIDE))).mode & 0o777).toBe(0o600);
    });

    it("moves an undecryptable file aside on get, without leaking the value", async () => {
      const writer = make();
      await writer.set("k", "v");
      await writer.set("other", "w");
      const { c, onRecovered } = makeRecovering(
        fakeSafeStorage({
          decryptString: () => {
            throw new Error("key changed SECRET");
          },
        }),
      );
      await expect(c.get("k")).resolves.toBeUndefined();
      expect(onRecovered).toHaveBeenCalledTimes(1);
      expect(await c.keys()).toEqual([]);
      expect(await fs.readdir(path.dirname(filePath))).toEqual([ASIDE]);
    });

    it("rejects with a constant message when the file cannot be moved aside", async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "{bad SECRETTEXT");
      const { c, onRecovered } = makeRecovering();
      const spy = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk-secret-path"));
      try {
        await expect(c.keys()).rejects.toThrow(/^Credentials file is unreadable$/);
      } finally {
        spy.mockRestore();
      }
      expect(onRecovered).not.toHaveBeenCalled();
    });
  });
});
