import { rename } from "node:fs/promises";

/** Codes Windows returns while another process (a kubectl exec, a virus scanner) holds the target open. */
const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAYS_MS = [50, 150, 400];

export interface RenameOptions {
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
}

/** `rename`, retried a few times on Windows when the target is momentarily held open; other errors fail at once. */
export async function renameWithRetry(from: string, to: string, opts: RenameOptions = {}): Promise<void> {
  const doRename = opts.rename ?? rename;
  const delays = opts.delaysMs ?? RETRY_DELAYS_MS;
  const retries = (opts.platform ?? process.platform) === "win32" ? delays.length : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(from, to);
      return;
    } catch (e) {
      if (attempt >= retries || !BUSY_CODES.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}
