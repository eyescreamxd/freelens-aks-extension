import path from "node:path";

export const TEMPORARY_EXEC_ERROR =
  "Freelens runs from a temporary folder, so kubeconfigs cannot point at it; install Freelens to a permanent location";

/**
 * The command a kubeconfig's exec runs. For a Freelens AppImage it is the AppImage file itself: its
 * `process.execPath` lies in a mount that is gone after Freelens exits, and another user could recreate it. The
 * AppImage is used only on Linux, when `APPDIR` (the mount) holds the executable and `APPIMAGE` is an absolute path
 * to a file, so variables inherited from another AppImage are ignored. Otherwise the executable is used. A command
 * inside the temporary folder is refused for the same reason as the mount.
 */
export function execCommandFor(deps: {
  execPath: string;
  appImage: string | undefined;
  appDir: string | undefined;
  isFile: (file: string) => boolean;
  tmpDir: string;
  platform: NodeJS.Platform;
}): { command: string } | { error: string } {
  const p = pathFor(deps.platform);
  const { appImage, appDir } = deps;
  const isAppImage =
    deps.platform === "linux" &&
    appImage !== undefined &&
    appDir !== undefined &&
    p.isAbsolute(appImage) &&
    p.isAbsolute(appDir) &&
    isInside(deps.execPath, appDir, deps.platform) &&
    deps.isFile(appImage);
  const command = isAppImage ? appImage : deps.execPath;
  if (!p.isAbsolute(command) || isInside(command, deps.tmpDir, deps.platform)) {
    return { error: TEMPORARY_EXEC_ERROR };
  }
  return { command };
}

function pathFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function isInside(file: string, dir: string, platform: NodeJS.Platform): boolean {
  const p = pathFor(platform);
  const fold = (s: string): string => (platform === "win32" || platform === "darwin" ? s.toLowerCase() : s);
  const relative = p.relative(fold(p.resolve(dir)), fold(p.resolve(file)));
  return relative === "" || (!relative.startsWith("..") && !p.isAbsolute(relative));
}
