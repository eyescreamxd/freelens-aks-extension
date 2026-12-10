import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installHelper, removeObsoleteHelpers, selfTestCommand, selfTestHelper } from "./self-test";
import type { spawn as nodeSpawn } from "node:child_process";

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function fakeSpawn(behave: (child: FakeChild) => void) {
  const calls: Array<{ command: string; args: readonly string[]; options: { env?: NodeJS.ProcessEnv } }> = [];
  const spawn = ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, options });
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => behave(child));
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls };
}

describe("selfTestHelper", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is true for stdout ok and exit code 0", async () => {
    const { spawn, calls } = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("ok\n"));
      c.emit("close", 0);
    });
    await expect(selfTestHelper("/app/freelens", "/ext/bin/helper.mjs", spawn)).resolves.toBe(true);
    expect(calls[0].command).toBe("/app/freelens");
    expect(calls[0].args).toEqual(["/ext/bin/helper.mjs", "--self-test"]);
  });

  it("is false for exit code 9", async () => {
    const { spawn } = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("ok\n"));
      c.emit("close", 9);
    });
    await expect(selfTestHelper("/app/freelens", "/h.js", spawn)).resolves.toBe(false);
  });

  it("is false for other output", async () => {
    const { spawn } = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("not ok\n"));
      c.emit("close", 0);
    });
    await expect(selfTestHelper("/app/freelens", "/h.js", spawn)).resolves.toBe(false);
  });

  it("is false when the process cannot start", async () => {
    const { spawn } = fakeSpawn((c) => c.emit("error", new Error("ENOENT")));
    await expect(selfTestHelper("/missing", "/h.js", spawn)).resolves.toBe(false);
  });

  it("is false after a 10 s timeout and kills the process", async () => {
    vi.useFakeTimers();
    let child: FakeChild | undefined;
    const { spawn } = fakeSpawn((c) => {
      child = c;
    });
    const result = selfTestHelper("/app/freelens", "/h.js", spawn);
    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(false);
    expect(child?.kill).toHaveBeenCalled();
  });

  it("runs as Node with an allowlisted environment and an empty NODE_OPTIONS", async () => {
    const { spawn, calls } = fakeSpawn((c) => c.emit("close", 0));
    const source = {
      PATH: "/bin",
      SystemRoot: "C:/Windows",
      HOME: "/home/u",
      TMP: "/tmp",
      NODE_OPTIONS: "--require /evil.js",
      AZURE_CLIENT_SECRET: "SECRET",
      ELECTRON_RUN_AS_NODE: "0",
    };
    await selfTestHelper("/app/freelens", "/h.js", spawn, source);
    expect(calls[0].options.env).toEqual({
      PATH: "/bin",
      SystemRoot: "C:/Windows",
      HOME: "/home/u",
      TMP: "/tmp",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "",
    });
  });

  it("reads the real environment by default", async () => {
    const { spawn, calls } = fakeSpawn((c) => c.emit("close", 0));
    await selfTestHelper("/app/freelens", "/h.js", spawn);
    expect(calls[0].options.env?.PATH).toBe(process.env.PATH);
  });
});

describe("selfTestCommand", () => {
  it("spawns the command a kubeconfig will run", async () => {
    const { spawn, calls } = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("ok\n"));
      c.emit("close", 0);
    });
    await expect(selfTestCommand({ command: "/home/u/Freelens.AppImage" }, "/h.mjs", spawn)).resolves.toBe(true);
    expect(calls[0].command).toBe("/home/u/Freelens.AppImage");
  });

  it("fails without spawning when there is no usable command", async () => {
    const { spawn, calls } = fakeSpawn((c) => c.emit("close", 0));
    await expect(selfTestCommand({ error: "temporary" }, "/h.mjs", spawn)).resolves.toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("installHelper", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aks-helper-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("copies once and skips identical bytes", async () => {
    const src = join(dir, "helper.mjs");
    const dest = join(dir, "folder", "bin", "helper.mjs");
    await writeFile(src, "console.log('v1');\n");
    await expect(installHelper(src, dest)).resolves.toBe(true);
    expect(await readFile(dest, "utf8")).toBe("console.log('v1');\n");
    const before = (await stat(dest)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await expect(installHelper(src, dest)).resolves.toBe(false);
    expect((await stat(dest)).mtimeMs).toBe(before);
  });

  it("replaces a different file", async () => {
    const src = join(dir, "helper.mjs");
    const dest = join(dir, "bin", "helper.mjs");
    await writeFile(src, "v2");
    await installHelper(src, dest);
    await writeFile(src, "v3");
    await expect(installHelper(src, dest)).resolves.toBe(true);
    expect(await readFile(dest, "utf8")).toBe("v3");
  });

  it.skipIf(process.platform === "win32")(
    "keeps the helper at 0600 in a 0700 folder, also when it is unchanged",
    async () => {
      const src = join(dir, "helper.mjs");
      const bin = join(dir, "bin");
      const dest = join(bin, "helper.mjs");
      await writeFile(src, "v1");
      await installHelper(src, dest);
      expect((await stat(dest)).mode & 0o777).toBe(0o600);
      expect((await stat(bin)).mode & 0o777).toBe(0o700);
      await chmod(dest, 0o755);
      await chmod(bin, 0o755);
      await expect(installHelper(src, dest)).resolves.toBe(false);
      expect((await stat(dest)).mode & 0o777).toBe(0o600);
      expect((await stat(bin)).mode & 0o777).toBe(0o700);
    },
  );
});

describe("removeObsoleteHelpers", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aks-helper-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("removes the helper.js of older builds and leftover temp copies, keeping the current helper", async () => {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "helper.mjs"), "current");
    await writeFile(join(bin, "helper.js"), "old");
    await writeFile(join(bin, "helper.mjs.tmp-0a1b2c3d4e5f"), "partial");
    await writeFile(join(bin, "unrelated.txt"), "kept");
    await removeObsoleteHelpers(bin, "helper.mjs");
    expect((await readdir(bin)).sort()).toEqual(["helper.mjs", "unrelated.txt"]);
  });

  it("does nothing when the folder does not exist", async () => {
    await expect(removeObsoleteHelpers(join(dir, "missing"), "helper.mjs")).resolves.toBeUndefined();
  });
});
