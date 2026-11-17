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
/** 2: each ciphertext is `{k, v}`, bound to the key it is stored under. */
const FILE_VERSION = 2;
const UNREADABLE = "Credentials file is unreadable";
/** The temp file `write` renames into place; one left behind by a killed process holds every encrypted value. */
export const FALLBACK_TEMP = /^\.credentials\.[0-9a-f]{16}\.tmp$/;

type Values = Record<string, string>;

/** No prototype, so a key such as `__proto__` is an ordinary entry. */
const emptyValues = (): Values => Object.create(null) as Values;

export interface SafeStorageCredentialsDeps {
  safeStorage: SafeStorageLike;
  filePath: string;
  platform: NodeJS.Platform;
  /** Called after an unreadable file was moved aside, so the UI can say why the accounts are gone. */
  onRecovered?: () => void;
  now?: () => Date;
}

/**
 * Extension-local replacement for the host's `Credentials` on hosts that lack it.
 * Values are encrypted with Electron `safeStorage` into one JSON file. Operations are
 * serialized, the file is re-read on each one, and errors never carry keys or values.
 */
export class SafeStorageCredentials implements CredentialsLike {
  private queue: Promise<unknown> = Promise.resolve();
  /** Stale temps are swept once per instance, before its first write, inside the queue: never an in-flight one. */
  private tempsSwept = false;
  /** Moved-aside copies may exist (from this or an earlier run) until a write succeeds and removes them. */
  private quarantinePending = true;

  constructor(private readonly deps: SafeStorageCredentialsDeps) {}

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
      const value = this.decrypt(key, values[key]);
      if (value !== undefined) return value;
      // The encryption key changed (a reinstall, a new keychain), or a ciphertext was moved to another key: nothing
      // in the file can be trusted any more.
      await this.moveAside();
      return undefined;
    });
  }

  async set(key: string, value: string): Promise<void> {
    assertKey(key);
    assertValue(value);
    return this.enqueue(async () => {
      await this.requireAvailable();
      const values = await this.read();
      values[key] = this.encrypt(key, value);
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

  purgeQuarantine(): Promise<void> {
    return this.enqueue(() => removeQuarantined(this.deps.filePath));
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

  private encrypt(key: string, value: string): string {
    try {
      return this.deps.safeStorage.encryptString(JSON.stringify({ k: key, v: value })).toString("base64");
    } catch {
      throw new Error("Could not encrypt a credential");
    }
  }

  /** The value, or undefined when it does not decrypt or was encrypted for another key. */
  private decrypt(key: string, encoded: string): string | undefined {
    try {
      const parsed: unknown = JSON.parse(this.deps.safeStorage.decryptString(Buffer.from(encoded, "base64")));
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const { k, v } = parsed as { k?: unknown; v?: unknown };
      return k === key && typeof v === "string" ? v : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Reads the file. One that exists but cannot be parsed (zero-length after a power loss, damaged, another version)
   * is moved aside and counts as empty, so the user can sign in again instead of being stuck.
   */
  private async read(): Promise<Values> {
    let text: string;
    try {
      text = await fs.readFile(this.deps.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyValues();
      throw new Error(UNREADABLE);
    }
    const values = parseFile(text);
    if (values !== undefined) return values;
    await this.moveAside();
    return emptyValues();
  }

  /** Renames the file to `<file>.unreadable-<timestamp>` (0600) for inspection; the store starts empty. */
  private async moveAside(): Promise<void> {
    const { filePath } = this.deps;
    const stamp = (this.deps.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, "");
    const aside = `${filePath}.unreadable-${stamp}`;
    try {
      await fs.rename(filePath, aside);
    } catch {
      throw new Error(UNREADABLE);
    }
    await fs.chmod(aside, 0o600).catch(() => undefined);
    this.quarantinePending = true;
    this.deps.onRecovered?.();
  }

  private async write(values: Values): Promise<void> {
    const { filePath } = this.deps;
    const dir = path.dirname(filePath);
    const temp = path.join(dir, `.credentials.${randomBytes(8).toString("hex")}.tmp`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!this.tempsSwept) {
      this.tempsSwept = true;
      // Best effort: a residue that cannot be removed now must not block the write; a purge tries again.
      await removeMatching(dir, (name) => FALLBACK_TEMP.test(name)).catch(() => undefined);
    }
    try {
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: FILE_VERSION, values }));
        // On disk before the rename, so a power loss cannot leave a renamed but empty file.
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, filePath);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw new Error("Could not write the credentials file");
    }
    if (this.quarantinePending) {
      // The new file replaces the old one, so the moved-aside copies (every value they had) are only residue now.
      // Best effort: a copy that cannot be removed is tried again after the next write.
      const prefix = `${path.basename(filePath)}.unreadable-`;
      await removeMatching(dir, (name) => name.startsWith(prefix)).then(
        () => {
          this.quarantinePending = false;
        },
        () => undefined,
      );
    }
  }
}

/**
 * Deletes the `<file>.unreadable-*` copies and the write temps (`.credentials.<16 hex>.tmp`) next to `filePath`. Both
 * hold every encrypted value the file had, so the last sign-out and a switch to the host store remove them like the
 * file itself. Never names other files. Callers run it where no write of theirs is in flight.
 */
export async function removeQuarantined(filePath: string): Promise<void> {
  const prefix = `${path.basename(filePath)}.unreadable-`;
  await removeMatching(path.dirname(filePath), (name) => name.startsWith(prefix) || FALLBACK_TEMP.test(name));
}

async function removeMatching(dir: string, matches: (name: string) => boolean): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw new Error("Could not list the credentials folder");
  }
  for (const name of names) {
    if (matches(name)) await fs.rm(path.join(dir, name), { force: true });
  }
}

/** The values of a well-formed file, or undefined. */
function parseFile(text: string): Values | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { version, values } = parsed as { version?: unknown; values?: unknown };
  if (version !== FILE_VERSION || typeof values !== "object" || values === null || Array.isArray(values)) {
    return undefined;
  }
  const entries = Object.entries(values);
  if (entries.some(([k, v]) => !KEY_PATTERN.test(k) || typeof v !== "string")) return undefined;
  const out = emptyValues();
  for (const [k, v] of entries) out[k] = v as string;
  return out;
}

function assertKey(key: unknown): void {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new TypeError("Invalid credential key");
}

function assertValue(value: unknown): void {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
    throw new TypeError("Invalid credential value");
  }
}
