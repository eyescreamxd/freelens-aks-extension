import { describe, expect, it } from "vitest";
import { CHUNK_BYTES, SecretStore } from "./secret-store";

const KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_VALUE_BYTES = 65536;

function createFake() {
  const data = new Map<string, string>();
  const calls: string[] = [];
  const creds = {
    async isAvailable() {
      return true;
    },
    async get(key: string) {
      return data.get(key);
    },
    async set(key: string, value: string) {
      if (!KEY_RE.test(key)) throw new TypeError("invalid key");
      if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
        throw new TypeError("invalid value");
      }
      calls.push(`set:${key}`);
      // Yield so that unserialized operations would interleave.
      await Promise.resolve();
      data.set(key, value);
    },
    async delete(key: string) {
      calls.push(`delete:${key}`);
      await Promise.resolve();
      data.delete(key);
    },
    async keys() {
      return [...data.keys()].sort();
    },
  };
  return { creds, data, calls };
}

describe("SecretStore MSAL cache", () => {
  it("round-trips a 3-chunk cache and trims stale tail chunks", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const big = "a".repeat(150_000);
    await store.writeMsalCache(big);
    expect(data.get("msal.cache.count")).toBe("3");
    expect(await store.readMsalCache()).toBe(big);

    await store.writeMsalCache("0123456789");
    expect(data.get("msal.cache.count")).toBe("1");
    expect(data.has("msal.cache.1")).toBe(false);
    expect(data.has("msal.cache.2")).toBe(false);
    expect(await store.readMsalCache()).toBe("0123456789");
  });

  it("chunks multibyte text by bytes without cutting code points", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const text = "Привет😀".repeat(21_000);
    expect(text.length).toBeGreaterThan(100_000);
    await store.writeMsalCache(text);
    const count = Number(data.get("msal.cache.count"));
    expect(count).toBeGreaterThan(1);
    for (let i = 0; i < count; i++) {
      expect(Buffer.byteLength(data.get(`msal.cache.${i}`) as string, "utf8")).toBeLessThanOrEqual(CHUNK_BYTES);
    }
    expect(await store.readMsalCache()).toBe(text);
  });

  it("serializes overlapping writes", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const a = "A".repeat(130_000);
    const b = "B".repeat(70_000);
    const p1 = store.writeMsalCache(a);
    const p2 = store.writeMsalCache(b);
    await Promise.all([p1, p2]);
    expect(await store.readMsalCache()).toBe(b);
    expect(data.get("msal.cache.count")).toBe("2");
    expect(data.has("msal.cache.2")).toBe(false);
  });

  it("writes chunks, then count, then deletes the tail", async () => {
    const { creds, calls } = createFake();
    const store = new SecretStore(creds);
    await store.writeMsalCache("a".repeat(150_000));
    calls.length = 0;
    await store.writeMsalCache("a".repeat(70_000));
    expect(calls).toEqual(["set:msal.cache.0", "set:msal.cache.1", "set:msal.cache.count", "delete:msal.cache.2"]);
  });

  it("returns undefined when a chunk is missing or count is invalid", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    await store.writeMsalCache("a".repeat(150_000));
    data.delete("msal.cache.1");
    expect(await store.readMsalCache()).toBeUndefined();
    data.set("msal.cache.count", "garbage");
    expect(await store.readMsalCache()).toBeUndefined();
    data.delete("msal.cache.count");
    expect(await store.readMsalCache()).toBeUndefined();
  });
});

describe("SecretStore nonce, admin, clearAll", () => {
  it("keeps the nonce stable and rotates it", async () => {
    const { creds } = createFake();
    const store = new SecretStore(creds);
    const n1 = (await store.loadNonce()).nonce;
    expect(n1).toMatch(/^[0-9a-f]{64}$/);
    expect((await store.loadNonce()).nonce).toBe(n1);
    const n2 = await store.rotateNonce();
    expect(n2).toMatch(/^[0-9a-f]{64}$/);
    expect(n2).not.toBe(n1);
    expect((await store.loadNonce()).nonce).toBe(n2);
  });

  it("round-trips admin secrets under admin.<clusterKey>", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const secret = { clientCertificateData: "CERT", clientKeyData: "KEY" };
    await store.setAdmin("abc123", secret);
    expect(data.has("admin.abc123")).toBe(true);
    expect(await store.getAdmin("abc123")).toEqual(secret);
    await store.deleteAdmin("abc123");
    expect(await store.getAdmin("abc123")).toBeUndefined();
  });

  it("returns undefined for corrupt admin JSON", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    data.set("admin.k", "{not json");
    expect(await store.getAdmin("k")).toBeUndefined();
  });

  it("clearAll empties keys()", async () => {
    const { creds } = createFake();
    const store = new SecretStore(creds);
    await store.writeMsalCache("x");
    await store.setAdmin("k", { token: "t" });
    await store.loadNonce();
    await store.clearAll();
    expect(await creds.keys()).toEqual([]);
  });

  it("clearAll waits for an in-flight MSAL write", async () => {
    const { creds } = createFake();
    const store = new SecretStore(creds);
    const w = store.writeMsalCache("a".repeat(130_000));
    const c = store.clearAll();
    await Promise.all([w, c]);
    expect(await creds.keys()).toEqual([]);
  });

  it("parallel loadNonce calls agree with the stored nonce", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const [a, b] = await Promise.all([store.loadNonce(), store.loadNonce()]).then((r) => r.map((x) => x.nonce));
    expect(a).toBe(b);
    expect(data.get("helper.nonce.v2")).toBe(a);
  });

  it("regenerates a nonce that cannot be read, and reports it", async () => {
    const { creds, data } = createFake();
    data.set("helper.nonce.v2", "old");
    const get = creds.get.bind(creds);
    creds.get = async (key: string) => {
      if (key === "helper.nonce.v2") throw new Error("Could not decrypt a credential");
      return get(key);
    };
    const store = new SecretStore(creds);
    const { nonce, regenerated } = await store.loadNonce();
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(regenerated).toBe(true);
    expect(data.get("helper.nonce.v2")).toBe(nonce);
  });

  it("regenerates a stored nonce that is not a nonce", async () => {
    const { creds, data } = createFake();
    data.set("helper.nonce.v2", "");
    const store = new SecretStore(creds);
    const { nonce, regenerated } = await store.loadNonce();
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(regenerated).toBe(true);
  });

  it("reports an existing nonce as not regenerated", async () => {
    const { creds } = createFake();
    const store = new SecretStore(creds);
    const first = await store.loadNonce();
    expect(first.regenerated).toBe(false);
    await expect(store.loadNonce()).resolves.toEqual({ nonce: first.nonce, regenerated: false });
  });

  it("replaces the nonce of the first helper protocol, which kubeconfigs carried in clear", async () => {
    const { creds, data } = createFake();
    const legacy = "b".repeat(64);
    data.set("helper.nonce", legacy);
    const store = new SecretStore(creds);
    const { nonce, regenerated } = await store.loadNonce();
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(nonce).not.toBe(legacy);
    expect(regenerated).toBe(false);
    expect(data.has("helper.nonce")).toBe(false);
    expect(data.get("helper.nonce.v2")).toBe(nonce);
  });

  it("keeps a valid nonce of the current protocol", async () => {
    const { creds, data } = createFake();
    const current = "c".repeat(64);
    data.set("helper.nonce.v2", current);
    await expect(new SecretStore(creds).loadNonce()).resolves.toEqual({ nonce: current, regenerated: false });
  });

  it("fails when a new nonce cannot be stored either", async () => {
    const { creds } = createFake();
    creds.get = async () => {
      throw new Error("denied");
    };
    creds.set = async () => {
      throw new Error("denied");
    };
    const store = new SecretStore(creds);
    await expect(store.loadNonce()).rejects.toThrow("denied");
  });
});

describe("SecretStore admin cache ordering", () => {
  it("runs an admin write queued before clearAll first, so clearAll removes it", async () => {
    const { creds, data } = createFake();
    const slowSet = creds.set.bind(creds);
    creds.set = async (key: string, value: string) => {
      await new Promise((r) => setTimeout(r, 5));
      await slowSet(key, value);
    };
    const store = new SecretStore(creds);
    const write = store.setAdmin("k1", { token: "adm" });
    await store.clearAll();
    await write;
    expect(data.has("admin.k1")).toBe(false);
  });

  it("runs an admin delete after an MSAL write queued before it", async () => {
    const { creds, calls } = createFake();
    const store = new SecretStore(creds);
    await Promise.all([store.writeMsalCache("x"), store.deleteAdmin("k1")]);
    expect(calls.at(-1)).toBe("delete:admin.k1");
  });

  it("drain waits for every queued operation", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    void store.setAdmin("k1", { token: "adm" });
    await store.drain();
    expect(data.has("admin.k1")).toBe(true);
  });
});

describe("SecretStore clearAll and quarantined files", () => {
  it("purges quarantined credential files after deleting the keys", async () => {
    const { creds, data } = createFake();
    const order: string[] = [];
    const purgeQuarantine = async () => {
      order.push(`purge:${data.size}`);
    };
    const store = new SecretStore({ ...creds, purgeQuarantine });
    await store.writeMsalCache("x");
    await store.clearAll();
    expect(order).toEqual(["purge:0"]);
  });

  it("completes clearAll when purging the quarantine fails", async () => {
    const { creds, data } = createFake();
    const purgeQuarantine = async () => {
      throw new Error("EPERM: operation not permitted");
    };
    const store = new SecretStore({ ...creds, purgeQuarantine });
    await store.writeMsalCache("x");
    await expect(store.clearAll()).resolves.toBeUndefined();
    expect(data.size).toBe(0);
    // The queue keeps working for the rest of the sign-out.
    await expect(store.rotateNonce()).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it("clears a store that has no quarantine", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    await store.writeMsalCache("x");
    await store.clearAll();
    expect(data.size).toBe(0);
  });
});

describe("SecretStore host behaviour", () => {
  it("delegates isAvailable to the host", async () => {
    const { creds } = createFake();
    creds.isAvailable = async () => false;
    await expect(new SecretStore(creds).isAvailable()).resolves.toBe(false);
  });

  it("passes a host rejection to the caller and keeps serving the queue after it", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const set = creds.set;
    let fail = true;
    creds.set = async (key, value) => {
      if (fail) {
        fail = false;
        throw new Error("keychain refused");
      }
      return set(key, value);
    };
    const failed = store.writeMsalCache("first");
    const next = store.writeMsalCache("second");
    await expect(failed).rejects.toThrow("keychain refused");
    await expect(next).resolves.toBeUndefined();
    expect(await store.readMsalCache()).toBe("second");
    expect(data.get("msal.cache.count")).toBe("1");
  });

  it("moves a 4-byte character that would straddle the chunk limit whole into the next chunk", async () => {
    const { creds, data } = createFake();
    const store = new SecretStore(creds);
    const text = `${"a".repeat(CHUNK_BYTES - 2)}😀b`;
    await store.writeMsalCache(text);
    expect(data.get("msal.cache.count")).toBe("2");
    expect(data.get("msal.cache.0")).toBe("a".repeat(CHUNK_BYTES - 2));
    expect(data.get("msal.cache.1")).toBe("😀b");
    expect(await store.readMsalCache()).toBe(text);
  });
});
