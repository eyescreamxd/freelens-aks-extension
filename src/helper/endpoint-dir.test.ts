import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkEndpointDir } from "./endpoint-dir";

const posix = process.platform !== "win32";

describe("checkEndpointDir", () => {
  it("accepts a Windows pipe without looking at the file system", async () => {
    expect(await checkEndpointDir(String.raw`\\.\pipe\freelens-aks-0123456789abcdef`, "win32", undefined)).toBe("ok");
  });

  it("refuses when the user ID is unknown on POSIX", async () => {
    expect(await checkEndpointDir("/tmp/flaks-x/s.sock", "linux", undefined)).toBe("unsafe");
  });

  describe.skipIf(!posix)("on POSIX", () => {
    let base: string;
    const uid = process.getuid?.() ?? -1;
    beforeEach(async () => {
      base = await mkdtemp(join(tmpdir(), "flaks-dir-"));
    });
    afterEach(async () => {
      await rm(base, { recursive: true, force: true });
    });

    it("accepts a 0700 directory of the current user", async () => {
      const dir = join(base, "d");
      await mkdir(dir, { mode: 0o700 });
      expect(await checkEndpointDir(join(dir, "s.sock"), "linux", uid)).toBe("ok");
    });

    it("says missing for a folder that does not exist yet", async () => {
      expect(await checkEndpointDir(join(base, "none", "s.sock"), "linux", uid)).toBe("missing");
    });

    it("refuses a 0755 directory", async () => {
      const dir = join(base, "d");
      await mkdir(dir);
      await chmod(dir, 0o755);
      expect(await checkEndpointDir(join(dir, "s.sock"), "linux", uid)).toBe("unsafe");
    });

    it("refuses a directory of another user", async () => {
      const dir = join(base, "d");
      await mkdir(dir, { mode: 0o700 });
      expect(await checkEndpointDir(join(dir, "s.sock"), "linux", uid + 1)).toBe("unsafe");
    });

    it("refuses a symlink to a 0700 directory", async () => {
      const real = join(base, "real");
      await mkdir(real, { mode: 0o700 });
      const link = join(base, "link");
      await symlink(real, link);
      expect(await checkEndpointDir(join(link, "s.sock"), "linux", uid)).toBe("unsafe");
    });
  });
});
