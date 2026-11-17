// Plain Node, bundled into the helper: no host, React, mobx or Electron.

import { lstat } from "node:fs/promises";
import path from "node:path";

/**
 * Checks the folder of a POSIX socket endpoint before the helper connects: a real directory (not a symlink) owned by
 * the current user with mode 0700, which no other user can have put a listener into. "missing" while the server has
 * not created it yet. A Windows named pipe has no folder.
 */
export async function checkEndpointDir(
  endpoint: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): Promise<"ok" | "missing" | "unsafe"> {
  if (platform === "win32") return "ok";
  if (uid === undefined) return "unsafe";
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(path.dirname(endpoint));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unsafe";
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return "unsafe";
  if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700) return "unsafe";
  return "ok";
}
