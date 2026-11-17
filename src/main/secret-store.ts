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
}

/** Max UTF-8 bytes per stored chunk (host limit is 64 KiB per value). */
export const CHUNK_BYTES = 60_000;

const COUNT_KEY = "msal.cache.count";
const NONCE_KEY = "helper.nonce";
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

  /** Runs `task` after every earlier MSAL-cache operation settled. */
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

  async getAdmin(clusterKey: string): Promise<AdminSecret | undefined> {
    const raw = await this.creds.get(adminKey(clusterKey));
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      return parsed as AdminSecret;
    } catch {
      return undefined;
    }
  }

  setAdmin(clusterKey: string, secret: AdminSecret): Promise<void> {
    return this.creds.set(adminKey(clusterKey), JSON.stringify(secret));
  }

  deleteAdmin(clusterKey: string): Promise<void> {
    return this.creds.delete(adminKey(clusterKey));
  }

  getOrCreateNonce(): Promise<string> {
    return this.enqueue(async () => {
      const existing = await this.creds.get(NONCE_KEY);
      if (existing !== undefined) return existing;
      return this.storeNewNonce();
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
    });
  }
}

function parseCount(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d{1,6}$/.test(raw)) return undefined;
  return Number(raw);
}
