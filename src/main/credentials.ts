import { promises as fs } from "node:fs";
import path from "node:path";
import {
  FALLBACK_TEMP,
  removeQuarantined,
  SafeStorageCredentials,
  type SafeStorageLike,
} from "./safe-storage-credentials";

import type { CredentialsLike } from "./secret-store";

export interface ResolvedCredentials {
  credentials: CredentialsLike;
  source: "host" | "safeStorage";
}

/**
 * Prefers the host's `Common.Credentials` when it exists; otherwise falls back to an
 * extension-owned safeStorage file. When the host store wins, a stale fallback file is removed.
 */
export async function resolveCredentials(deps: {
  hostCredentials?: { forExtension(ext: object): CredentialsLike };
  extension: object;
  safeStorage: SafeStorageLike;
  folder: string;
  platform: NodeJS.Platform;
  /** Called when the fallback file was unreadable and moved aside. */
  onRecovered?: () => void;
}): Promise<ResolvedCredentials> {
  const filePath = path.join(deps.folder, "credentials.json");
  const host = deps.hostCredentials;
  if (typeof host?.forExtension === "function") {
    const credentials = host.forExtension(deps.extension);
    if (await hasFallbackFiles(filePath)) {
      // The fallback files mark that the host store has not been cleared since the fallback was in use. While the
      // host store cannot be reached they stay (unused, since the source is the host) so the next start clears it.
      if (!(await isAvailable(credentials))) return { credentials, source: "host" };
      // The fallback store was in use since the host store was last used (a host without Credentials in between):
      // whatever the host store still holds is from before then, and a sign-out since may have meant to remove it.
      await clearStore(credentials);
    }
    try {
      await fs.rm(filePath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    // Best effort: a moved-aside copy that cannot be removed must not keep the host store from being used.
    await removeQuarantined(filePath).catch(() => undefined);
    return { credentials, source: "host" };
  }
  return {
    credentials: new SafeStorageCredentials({
      safeStorage: deps.safeStorage,
      filePath,
      platform: deps.platform,
      onRecovered: deps.onRecovered,
    }),
    source: "safeStorage",
  };
}

/** Whether `credentials.json`, a moved-aside copy or a write temp of it exists; a listing failure counts as yes. */
async function hasFallbackFiles(filePath: string): Promise<boolean> {
  const base = path.basename(filePath);
  try {
    const names = await fs.readdir(path.dirname(filePath));
    return names.some((n) => n === base || n.startsWith(`${base}.unreadable-`) || FALLBACK_TEMP.test(n));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

async function isAvailable(credentials: CredentialsLike): Promise<boolean> {
  try {
    return await credentials.isAvailable();
  } catch {
    return false;
  }
}

/** Deletes every key of the store, which the caller found available. Fails with a fixed message. */
async function clearStore(credentials: CredentialsLike): Promise<void> {
  try {
    for (const key of await credentials.keys()) await credentials.delete(key);
  } catch {
    throw new Error("Could not clear the host credential store");
  }
}
