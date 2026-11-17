import { randomBytes } from "node:crypto";

import type { AdminSecret } from "./kubeconfig";

/**
 * Structural subset of `Common.ExtensionCredentials` that the store needs.
 * Declared locally so the store stays testable without the real host.
 */
export interface CredentialsLike {
  isAvailable(): Promise<boolean>;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** Deletes copies of the store that were moved aside as unreadable; they still hold encrypted secrets. */
  purgeQuarantine?(): Promise<void>;
}

/** Max UTF-8 bytes per stored chunk (host limit is 64 KiB per value). */
export const CHUNK_BYTES = 60_000;

const COUNT_KEY = "msal.cache.count";
/** The nonce of the helper protocol 2, from which per-cluster keys are derived. */
const NONCE_KEY = "helper.nonce.v2";
/** The nonce of protocol 1, which every kubeconfig carried in clear: never reused. */
const LEGACY_NONCE_KEY = "helper.nonce";
const NONCE_PATTERN = /^[0-9a-f]{64}$/;
const chunkKey = (i: number): string => `msal.cache.${i}`;
const adminKey = (clusterKey: string): string => `admin.${clusterKey}`;

/** Splits on code-point boundaries so no chunk exceeds `maxBytes` UTF-8 bytes. */
function splitByBytes(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (currentBytes + size > maxBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += ch;
    currentBytes += size;
  }
  if (current !== "" || chunks.length === 0) chunks.push(current);
  return chunks;
}

export class SecretStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly creds: CredentialsLike) {}

  isAvailable(): Promise<boolean> {
    return this.creds.isAvailable();
  }

  /** Runs `task` after every earlier operation (MSAL cache, admin cache, nonce, clearAll) settled. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  readMsalCache(): Promise<string | undefined> {
    return this.enqueue(async () => {
      const count = parseCount(await this.creds.get(COUNT_KEY));
      if (count === undefined) return undefined;
      const parts: string[] = [];
      for (let i = 0; i < count; i++) {
        const part = await this.creds.get(chunkKey(i));
        if (part === undefined) return undefined;
        parts.push(part);
      }
      return parts.join("");
    });
  }

  writeMsalCache(serialized: string): Promise<void> {
    return this.enqueue(async () => {
      const chunks = splitByBytes(serialized, CHUNK_BYTES);
      const previous = parseCount(await this.creds.get(COUNT_KEY));
      for (let i = 0; i < chunks.length; i++) await this.creds.set(chunkKey(i), chunks[i]);
      await this.creds.set(COUNT_KEY, String(chunks.length));
      for (let i = chunks.length; i < (previous ?? 0); i++) await this.creds.delete(chunkKey(i));
    });
  }

  /** Resolves once every operation queued so far has settled; used on deactivation. */
  drain(): Promise<void> {
    return this.queue.then(() => undefined);
  }

  getAdmin(clusterKey: string): Promise<AdminSecret | undefined> {
    return this.enqueue(async () => {
      const raw = await this.creds.get(adminKey(clusterKey));
      if (raw === undefined) return undefined;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
        return parsed as AdminSecret;
      } catch {
        return undefined;
      }
    });
  }

  /** Queued, so a clearAll() or deleteAdmin() requested after this call runs after the write and removes it. */
  setAdmin(clusterKey: string, secret: AdminSecret): Promise<void> {
    return this.enqueue(() => this.creds.set(adminKey(clusterKey), JSON.stringify(secret)));
  }

  deleteAdmin(clusterKey: string): Promise<void> {
    return this.enqueue(() => this.creds.delete(adminKey(clusterKey)));
  }

  /**
   * Returns the stored nonce, or creates one. A nonce that cannot be read (a keychain refusal, a changed encryption
   * key) or is malformed is replaced, and `regenerated` says so: every kubeconfig then needs rewriting, which the
   * activation's catalog apply does. Fails only when a new nonce cannot be stored either.
   */
  loadNonce(): Promise<{ nonce: string; regenerated: boolean }> {
    return this.enqueue(async () => {
      // A missing current nonce then counts as a first start: a new one, rewritten into every kubeconfig, silently.
      await this.creds.delete(LEGACY_NONCE_KEY).catch(() => undefined);
      let existing: string | undefined;
      let unreadable = false;
      try {
        existing = await this.creds.get(NONCE_KEY);
      } catch {
        unreadable = true;
      }
      if (existing !== undefined && NONCE_PATTERN.test(existing)) return { nonce: existing, regenerated: false };
      const regenerated = unreadable || existing !== undefined;
      if (unreadable) await this.creds.delete(NONCE_KEY).catch(() => undefined);
      return { nonce: await this.storeNewNonce(), regenerated };
    });
  }

  rotateNonce(): Promise<string> {
    return this.enqueue(() => this.storeNewNonce());
  }

  private async storeNewNonce(): Promise<string> {
    const nonce = randomBytes(32).toString("hex");
    await this.creds.set(NONCE_KEY, nonce);
    return nonce;
  }

  clearAll(): Promise<void> {
    return this.enqueue(async () => {
      for (const key of await this.creds.keys()) await this.creds.delete(key);
      try {
        await this.creds.purgeQuarantine?.();
      } catch {
        // The keys are gone; a moved-aside copy that cannot be removed now (a scanner holding it, say) must not stop
        // the rest of the sign-out. The next last sign-out or a switch to the host store tries again.
      }
    });
  }
}

function parseCount(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d{1,6}$/.test(raw)) return undefined;
  return Number(raw);
}
