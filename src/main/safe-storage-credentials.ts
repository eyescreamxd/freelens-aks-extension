import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import type { CredentialsLike } from "./secret-store";

/** The part of Electron's `safeStorage` this store uses; injected, never imported from electron. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(enc: Buffer): string;
  /** Linux only. */
  getSelectedStorageBackend?(): string;
}

/** Linux backends that keep the key in a session secret store; anything else fails closed. */
export const LINUX_BACKENDS: readonly string[] = ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"];

const KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_VALUE_BYTES = 65536;
const FILE_VERSION = 1;
const UNREADABLE = "Credentials file is unreadable";

type Values = Record<string, string>;

/**
 * Extension-local replacement for the host's `Credentials` on hosts that lack it.
 * Values are encrypted with Electron `safeStorage` into one JSON file. Operations are
 * serialized, the file is re-read on each one, and errors never carry keys or values.
 */
export class SafeStorageCredentials implements CredentialsLike {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { safeStorage: SafeStorageLike; filePath: string; platform: NodeJS.Platform }) {}

  async isAvailable(): Promise<boolean> {
    const { safeStorage, platform } = this.deps;
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (platform !== "linux") return true;
      if (typeof safeStorage.getSelectedStorageBackend !== "function") return false;
      return LINUX_BACKENDS.includes(safeStorage.getSelectedStorageBackend());
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | undefined> {
    assertKey(key);
    return this.enqueue(async () => {
      await this.requireAvailable();
      const values = await this.read();
      if (!Object.hasOwn(values, key)) return undefined;
      const encoded = values[key];
      try {
        return this.deps.safeStorage.decryptString(Buffer.from(encoded, "base64"));
      } catch {
        throw new Error("Could not decrypt a credential");
      }
    });
  }

  async set(key: string, value: string): Promise<void> {
    assertKey(key);
    assertValue(value);
    return this.enqueue(async () => {
      await this.requireAvailable();
      const values = await this.read();
      values[key] = this.encrypt(value);
      await this.write(values);
    });
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    return this.enqueue(async () => {
      await this.requireAvailable();
      const values = await this.read();
      if (!Object.hasOwn(values, key)) return;
      delete values[key];
      await this.write(values);
    });
  }

  async keys(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.requireAvailable();
      return Object.keys(await this.read()).sort();
    });
  }

  /** Runs `task` after every earlier operation settled; a rejection never wedges the chain. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async requireAvailable(): Promise<void> {
    if (!(await this.isAvailable())) throw new Error("Encrypted credential storage is not available");
  }

  private encrypt(value: string): string {
    try {
      return this.deps.safeStorage.encryptString(value).toString("base64");
    } catch {
      throw new Error("Could not encrypt a credential");
    }
  }

  private async read(): Promise<Values> {
    let text: string;
    try {
      text = await fs.readFile(this.deps.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
      throw new Error(UNREADABLE);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(UNREADABLE);
    }
    if (typeof parsed !== "object" || parsed === null) throw new Error(UNREADABLE);
    const { version, values } = parsed as { version?: unknown; values?: unknown };
    if (version !== FILE_VERSION || typeof values !== "object" || values === null || Array.isArray(values)) {
      throw new Error(UNREADABLE);
    }
    const entries = Object.entries(values);
    if (entries.some(([k, v]) => !KEY_PATTERN.test(k) || typeof v !== "string")) throw new Error(UNREADABLE);
    return Object.fromEntries(entries) as Values;
  }

  private async write(values: Values): Promise<void> {
    const { filePath } = this.deps;
    const dir = path.dirname(filePath);
    const temp = path.join(dir, `.credentials.${randomBytes(8).toString("hex")}.tmp`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temp, JSON.stringify({ version: FILE_VERSION, values }), { mode: 0o600, flag: "wx" });
      await fs.rename(temp, filePath);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw new Error("Could not write the credentials file");
    }
  }
}

function assertKey(key: unknown): void {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new TypeError("Invalid credential key");
}

function assertValue(value: unknown): void {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
    throw new TypeError("Invalid credential value");
  }
}
