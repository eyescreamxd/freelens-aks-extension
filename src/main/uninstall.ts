import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { removeQuarantined } from "./safe-storage-credentials";

/**
 * Freelens has no uninstall hook: it deletes the managed install directory and deactivates the extension, in an
 * order that is not guaranteed, and a disabled extension runs no code when it is uninstalled. Deactivation therefore
 * watches the install directory until the extension is activated again, and wipes what the extension created once
 * it is gone; an uninstall the watch did not see is caught by the install marker at the next activation
 * (`checkReinstall`). A disable, an upgrade or a development reload leaves the directory in place.
 */

/** How often the install directory is checked in the first `UNINSTALL_WINDOW_MS` after deactivation, and after. */
export const UNINSTALL_CHECK_MS = 500;
export const UNINSTALL_WINDOW_MS = 10_000;
export const UNINSTALL_IDLE_CHECK_MS = 5_000;

/** The host's name for a managed build: `<version>-<digest8>`, the test it uses itself for a managed install. */
const BUILD_DIRECTORY = /^.+-[0-9a-f]{8}$/;

/**
 * The `<extensionsRoot>/<name>` directory an uninstall deletes, from the directory of the main bundle
 * (`<package>/dist`). An upgrade deletes only the superseded `<version>-<digest8>` build below it, so the check is
 * on this directory, not on the build. Undefined for an install registered in place, which an uninstall only forgets:
 * as for the host, a managed install is exactly `<extensionsRoot>/<name>/<version>-<digest8>`, compared with
 * `path.relative` so that case and separators on Windows do not matter.
 */
export function managedInstallDirectory(bundleDir: string, extensionsRoot: string): string | undefined {
  const relative = path.relative(extensionsRoot, path.resolve(bundleDir, ".."));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const segments = relative.split(/[\\/]/);
  if (segments.length !== 2 || !BUILD_DIRECTORY.test(segments[1])) return undefined;
  return path.join(extensionsRoot, segments[0]);
}

/** Whether `dir` still exists. Only a missing directory counts as gone; any other failure counts as present. */
export function installPresence(dir: string): () => Promise<boolean> {
  return async () => {
    try {
      return (await fs.stat(dir)).isDirectory();
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code !== "ENOENT";
    }
  };
}

const EPOCH_KEY = Symbol.for("freelens-aks-extension.activationEpoch");
const epochs = globalThis as unknown as Record<symbol, number | undefined>;

/**
 * Counts activations across bundles. An upgrade or a development reload loads a new copy of the bundle, with its own
 * module state and instance, so the count lives on `globalThis`, where the old copy sees the new activation.
 */
export function activationEpoch(): number {
  return epochs[EPOCH_KEY] ?? 0;
}

export function nextActivationEpoch(): number {
  const next = activationEpoch() + 1;
  epochs[EPOCH_KEY] = next;
  return next;
}

export interface UninstallWatchDeps {
  /** Whether the install directory is still there; a rejection counts as present. */
  installed: () => Promise<boolean>;
  /** False once another activation of the extension started. */
  current: () => boolean;
  wipe: () => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  intervalMs: number;
  windowMs: number;
  /** The interval after `windowMs`. */
  slowIntervalMs: number;
}

export type UninstallOutcome = "wiped" | "superseded";

/**
 * Checks the install at once, then every `intervalMs` until `windowMs` have passed, then every `slowIntervalMs`;
 * wipes when it is gone. Stops without wiping as soon as another activation started; otherwise it runs until the
 * process ends, on timers that do not keep it alive. Never rejects.
 */
export async function watchForUninstall(deps: UninstallWatchDeps): Promise<UninstallOutcome> {
  const end = deps.now() + deps.windowMs;
  for (;;) {
    if (!deps.current()) return "superseded";
    const present = await deps.installed().catch(() => true);
    if (!deps.current()) return "superseded";
    if (!present) {
      await deps.wipe().catch(() => undefined);
      return "wiped";
    }
    const left = end - deps.now();
    await deps.sleep(left > 0 ? Math.min(deps.intervalMs, left) : deps.slowIntervalMs);
  }
}

/** A sleep whose timer does not keep the process alive when the application quits meanwhile. */
export function unrefSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

export interface WipeDeps {
  /** The extension's file folder; unknown when activation failed before reading it. */
  folder: string | undefined;
  /** The secret store of the last activation, when it got that far. */
  secrets: { clearAll(): Promise<void> } | undefined;
  /** `<userData>/extension-store/<storeName>/aks-connector-store.json`; the host never deletes a key, so the file goes. */
  storeFile: string;
  /** False once another activation started; checked before every step, the rest is skipped. */
  current: () => boolean;
  log: (message: string) => void;
}

export type WipeOutcome = "done" | "failed" | "superseded";

const PREFIX = "[AKS-CONNECTOR]: uninstall cleanup";

/** The marker of the install the data belongs to, in the extension's folder (see `checkReinstall`). */
export const INSTALL_MARKER = "install.json";

/**
 * Removes everything the extension created: the secrets (with the host's store, its keys), the fallback credentials
 * file with its moved-aside copies and temps, the kubeconfigs, the exec helper, the install marker and the store file.
 * Each step is best effort and logs a fixed message; nothing outside the extension's folder and store file is
 * touched. Stops before the next step once another activation started. Never rejects.
 */
export async function wipeExtensionData(deps: WipeDeps): Promise<WipeOutcome> {
  const { folder } = deps;
  const steps: Array<[what: string, task: () => Promise<void> | void]> = [
    ["clearing the secrets", () => deps.secrets?.clearAll()],
  ];
  if (folder !== undefined) {
    const credentialsFile = path.join(folder, "credentials.json");
    const removeDir = (name: string) => () => fs.rm(path.join(folder, name), { recursive: true, force: true });
    steps.push(
      [
        "removing the credentials file",
        async () => {
          await fs.rm(credentialsFile, { force: true });
          await removeQuarantined(credentialsFile);
        },
      ],
      ["removing the kubeconfigs", removeDir("kubeconfigs")],
      ["removing the exec helper", removeDir("bin")],
      ["removing the install marker", () => fs.rm(path.join(folder, INSTALL_MARKER), { force: true })],
    );
  }
  steps.push(["removing the store file", () => fs.rm(deps.storeFile, { force: true })]);
  let outcome: WipeOutcome = "done";
  for (const [what, task] of steps) {
    if (!deps.current()) return "superseded";
    try {
      await task();
    } catch {
      deps.log(`${PREFIX}: ${what} failed`);
      outcome = "failed";
    }
  }
  return outcome;
}

/** What tells one `<extensionsRoot>/<name>` directory from a new one at the same path. */
export interface InstallIdentity {
  dir: string;
  ino: string;
  birthtimeNs: string;
}

/** The identity of `dir` (`fs.stat` with bigints); undefined when it cannot be read. */
export async function readInstallIdentity(dir: string): Promise<InstallIdentity | undefined> {
  try {
    const stat = await fs.stat(dir, { bigint: true });
    return { dir, ino: stat.ino.toString(), birthtimeNs: stat.birthtimeNs.toString() };
  } catch {
    return undefined;
  }
}

/**
 * True only when the recorded and the current identity are of the same directory and differ in a field both know
 * (a zero `ino` or `birthtimeNs` is unknown and not compared). Different `dir`, or nothing comparable: false.
 */
export function wasReinstalled(recorded: InstallIdentity, current: InstallIdentity): boolean {
  if (path.relative(recorded.dir, current.dir) !== "") return false;
  const differs = (a: string, b: string): boolean => a !== "0" && b !== "0" && a !== b;
  return differs(recorded.ino, current.ino) || differs(recorded.birthtimeNs, current.birthtimeNs);
}

export interface ReinstallCheckDeps {
  /** `<folder>/install.json`. */
  markerFile: string;
  /** From `managedInstallDirectory`; undefined for an install from a folder. */
  managedDir: string | undefined;
  identity: (dir: string) => Promise<InstallIdentity | undefined>;
  /** Wipes the data the unseen uninstall left; anything but "done" keeps the old marker, so the next start retries. */
  wipe: () => Promise<WipeOutcome>;
  log: (message: string) => void;
}

export type ReinstallOutcome = "wiped" | "wipe-incomplete" | "recorded" | "cleared" | "unknown";

const DIGITS = /^\d+$/;

async function readMarker(file: string): Promise<InstallIdentity | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { dir, ino, birthtimeNs } = parsed as Record<string, unknown>;
    if (typeof dir !== "string" || typeof ino !== "string" || typeof birthtimeNs !== "string") return undefined;
    if (!DIGITS.test(ino) || !DIGITS.test(birthtimeNs)) return undefined;
    return { dir, ino, birthtimeNs };
  } catch {
    return undefined;
  }
}

async function writeMarker(file: string, identity: InstallIdentity): Promise<void> {
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(identity), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Run at activation, before the store and the accounts load. The host creates `<extensionsRoot>/<name>` again only
 * after an uninstall deleted it, so an identity other than the one the last activation recorded means an uninstall
 * happened that no running instance saw (the extension was disabled, or Freelens quit first): the data left then is
 * wiped. The current identity is recorded after a wipe that ran to the end, or when none was needed. A wipe that a
 * deactivation stopped, or whose step failed, leaves the old identity recorded (put back if the wipe removed it), so
 * the next activation wipes again instead of loading what is left. An install from a folder removes the marker, so
 * that its data does not count as left behind when a managed install follows. Never rejects.
 */
export async function checkReinstall(deps: ReinstallCheckDeps): Promise<ReinstallOutcome> {
  if (deps.managedDir === undefined) {
    await fs.rm(deps.markerFile, { force: true }).catch(() => undefined);
    return "cleared";
  }
  const current = await deps.identity(deps.managedDir).catch(() => undefined);
  if (current === undefined) return "unknown";
  const recorded = await readMarker(deps.markerFile);
  let outcome: ReinstallOutcome = "recorded";
  if (recorded !== undefined && wasReinstalled(recorded, current)) {
    const wiped = await deps.wipe().catch((): WipeOutcome => "failed");
    if (wiped !== "done") {
      await writeMarker(deps.markerFile, recorded).catch(() =>
        deps.log("[AKS-CONNECTOR]: could not keep the install marker for the next cleanup"),
      );
      return "wipe-incomplete";
    }
    outcome = "wiped";
  }
  try {
    await writeMarker(deps.markerFile, current);
  } catch {
    deps.log("[AKS-CONNECTOR]: could not record the install marker");
  }
  return outcome;
}

/** The log line for a wipe of data an unseen uninstall left: by its outcome, none when a new activation stopped it. */
export function reinstallMessage(outcome: WipeOutcome): { level: "info" | "warn"; message: string } | undefined {
  if (outcome === "done")
    return { level: "info", message: "[AKS-CONNECTOR]: data left by an earlier uninstall was removed" };
  if (outcome === "failed") {
    return { level: "warn", message: "[AKS-CONNECTOR]: data left by an earlier uninstall could not all be removed" };
  }
  return undefined;
}
