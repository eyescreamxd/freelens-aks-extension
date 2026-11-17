import child_process from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameWithRetry } from "./fs-util";

const SELF_TEST_TIMEOUT_MS = 10_000;

/** What the helper process needs to start on each platform; nothing else of Freelens' environment is passed. */
const INHERITED_ENV = ["PATH", "SystemRoot", "HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR"];

/** The allowlisted variables of `source` (read case-insensitively on Windows by `process.env` itself). */
function helperEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of INHERITED_ENV) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" };
}

/** Runs `execPath helperPath --self-test` as Node; true only for stdout `ok` and exit code 0 within 10 s. */
export function selfTestHelper(
  execPath: string,
  helperPath: string,
  spawn: typeof child_process.spawn = child_process.spawn,
  source: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: child_process.ChildProcess;
    try {
      child = spawn(execPath, [helperPath, "--self-test"], {
        env: helperEnv(source),
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, SELF_TEST_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 1024) stdout += chunk.toString("utf8");
    });
    child.on("error", () => finish(false));
    child.on("close", (code: number | null) => finish(code === 0 && stdout.trim() === "ok"));
  });
}

/** Self-tests the command kubeconfigs will run; false without spawning when there is none. */
export function selfTestCommand(
  execCommand: { command: string } | { error: string },
  helperPath: string,
  spawn: typeof child_process.spawn = child_process.spawn,
): Promise<boolean> {
  if ("error" in execCommand) return Promise.resolve(false);
  return selfTestHelper(execCommand.command, helperPath, spawn);
}

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Copies `src` to `dest` through a temp file and rename, only when the bytes differ. True when `dest` changed. The
 * file is 0600 and its folder 0700, also when unchanged: Node runs it as a script argument, so it needs no execute bit.
 */
export async function installHelper(src: string, dest: string): Promise<boolean> {
  const data = await readFile(src);
  const current = await readIfExists(dest);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await chmod(dirname(dest), 0o700);
  if (current?.equals(data)) {
    await chmod(dest, 0o600);
    return false;
  }
  const tmp = `${dest}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    // `wx`: never through a file or link that is already there.
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await renameWithRetry(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return true;
}

/**
 * Removes what earlier installs left in the helper folder: the `helper.js` of builds before the `.mjs` bundle, and
 * temp copies of an install that was interrupted. Kubeconfigs are rewritten to point at `current` on activation.
 */
export async function removeObsoleteHelpers(binDir: string, current: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(binDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const name of names) {
    if (name === "helper.js" || name.startsWith(`${current}.tmp-`)) await rm(join(binDir, name), { force: true });
  }
}
