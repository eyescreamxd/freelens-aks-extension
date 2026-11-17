import { promises as fs } from "node:fs";
import path from "node:path";
import { removeQuarantined, SafeStorageCredentials, type SafeStorageLike } from "./safe-storage-credentials";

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
