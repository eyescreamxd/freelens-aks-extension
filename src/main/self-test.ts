import child_process from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const SELF_TEST_TIMEOUT_MS = 10_000;

/** Runs `execPath helperPath --self-test` as Node; true only for stdout `ok` and exit code 0 within 10 s. */
export function selfTestHelper(
  execPath: string,
  helperPath: string,
  spawn: typeof child_process.spawn = child_process.spawn,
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
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" },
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

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Copies `src` to `dest` through a temp file and rename, only when the bytes differ. True when `dest` changed. */
export async function installHelper(src: string, dest: string): Promise<boolean> {
  const data = await readFile(src);
  const current = await readIfExists(dest);
  if (current?.equals(data)) return false;
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, data, { mode: 0o644 });
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return true;
}
