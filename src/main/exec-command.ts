import path from "node:path";

export const TEMPORARY_EXEC_ERROR =
  "Freelens runs from a temporary folder, so kubeconfigs cannot point at it; install Freelens to a permanent location";

/**
 * The command a kubeconfig's exec runs: the AppImage itself when Freelens runs as one (its `process.execPath` lies in
 * a mount that is gone after Freelens exits, and another user could recreate it), else the executable. A command
 * inside the temporary folder is refused for the same reason.
 */
export function execCommandFor(deps: {
  execPath: string;
  appImage: string | undefined;
  tmpDir: string;
  platform: NodeJS.Platform;
}): { command: string } | { error: string } {
  const command = deps.appImage !== undefined && deps.appImage !== "" ? deps.appImage : deps.execPath;
  if (!path.isAbsolute(command) || isInside(command, deps.tmpDir, deps.platform)) {
    return { error: TEMPORARY_EXEC_ERROR };
  }
  return { command };
}

function isInside(file: string, dir: string, platform: NodeJS.Platform): boolean {
  const fold = (p: string): string => (platform === "win32" || platform === "darwin" ? p.toLowerCase() : p);
  const relative = path.relative(fold(path.resolve(dir)), fold(path.resolve(file)));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
