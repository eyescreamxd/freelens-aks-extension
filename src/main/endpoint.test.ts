import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openEndpoint, ROTATION_FAILED, rotateIfReassigned, sweepStaleEndpointDirs } from "./endpoint";
import { EndpointInUseError } from "./helper-server";

function setup(opts: { platform?: NodeJS.Platform; id?: string; unsafe?: number; inUse?: number; fail?: Error } = {}) {
  let id = opts.id;
  let counter = 0;
  let unsafe = opts.unsafe ?? 0;
  let inUse = opts.inUse ?? 0;
  const started: string[] = [];
  const deps = {
    platform: opts.platform ?? ("linux" as NodeJS.Platform),
    base: "/run/user/1000",
    uid: 1000,
    getId: () => id,
    setId: vi.fn((v: string) => {
      id = v;
    }),
    newId: () => `${++counter}`.padStart(16, "0"),
    prepareDir: vi.fn(async () => {
      if (unsafe > 0) {
        unsafe--;
        return "unsafe" as const;
      }
      return "ok" as const;
    }),
    createServer: vi.fn((endpoint: string) => ({
      start: async () => {
        if (opts.fail) throw opts.fail;
        if (inUse > 0) {
          inUse--;
          throw new EndpointInUseError();
        }
        started.push(endpoint);
      },
    })),
  };
  return { deps, started, getId: () => id };
}

describe("openEndpoint", () => {
  it("creates and stores an endpoint id once", async () => {
    const { deps, started } = setup();
    const result = await openEndpoint(deps);
    expect(deps.setId).toHaveBeenCalledWith("0000000000000001");
    expect(result.endpoint).toBe("/run/user/1000/flaks-0000000000000001/s.sock");
    expect(result.reassigned).toBe(false);
    expect(started).toEqual([result.endpoint]);
    expect(deps.prepareDir).toHaveBeenCalledWith("/run/user/1000/flaks-0000000000000001", 1000);
  });

  it("keeps an existing id", async () => {
    const { deps } = setup({ id: "abcdefabcdefabcd" });
    const result = await openEndpoint(deps);
    expect(deps.setId).not.toHaveBeenCalled();
    expect(result.endpoint).toContain("flaks-abcdefabcdefabcd");
  });

  it("uses a named pipe on Windows without preparing a directory", async () => {
    const { deps } = setup({ platform: "win32", id: "abcdefabcdefabcd" });
    const result = await openEndpoint(deps);
    expect(result.endpoint).toBe("\\\\.\\pipe\\freelens-aks-abcdefabcdefabcd");
    expect(deps.prepareDir).not.toHaveBeenCalled();
  });

  it("takes a new id when the directory is unsafe", async () => {
    const { deps, getId } = setup({ id: "abcdefabcdefabcd", unsafe: 1 });
    const result = await openEndpoint(deps);
    expect(getId()).toBe("0000000000000001");
    expect(result.reassigned).toBe(true);
    expect(result.endpoint).toContain("flaks-0000000000000001");
  });

  it("fails when the new directory is unsafe as well", async () => {
    const { deps } = setup({ id: "abcdefabcdefabcd", unsafe: 2 });
    await expect(openEndpoint(deps)).rejects.toThrow("not safe");
  });

  it("takes a new id once when the endpoint is in use", async () => {
    const { deps, getId, started } = setup({ id: "abcdefabcdefabcd", inUse: 1 });
    const result = await openEndpoint(deps);
    expect(getId()).toBe("0000000000000001");
    expect(result.reassigned).toBe(true);
    expect(started).toEqual(["/run/user/1000/flaks-0000000000000001/s.sock"]);
  });

  it("gives up after a second conflict", async () => {
    const { deps } = setup({ id: "abcdefabcdefabcd", inUse: 2 });
    await expect(openEndpoint(deps)).rejects.toBeInstanceOf(EndpointInUseError);
  });

  it("passes other listen errors through without a new id", async () => {
    const { deps } = setup({ id: "abcdefabcdefabcd", fail: new Error("EACCES") });
    await expect(openEndpoint(deps)).rejects.toThrow("EACCES");
    expect(deps.setId).not.toHaveBeenCalled();
  });
});

describe("rotateIfReassigned", () => {
  const opened = (reassigned: boolean) => {
    const stop = vi.fn(async () => undefined);
    return { stop, opened: { endpoint: "/ep", server: { stop }, reassigned } };
  };

  it("keeps the nonce of an endpoint that was not reassigned", async () => {
    const { opened: o, stop } = opened(false);
    const rotate = vi.fn(async () => "new");
    await expect(rotateIfReassigned(o, "old", rotate)).resolves.toEqual({
      server: o.server,
      endpoint: "/ep",
      nonce: "old",
    });
    expect(rotate).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("returns the new nonce of a reassigned endpoint", async () => {
    const { opened: o, stop } = opened(true);
    await expect(rotateIfReassigned(o, "old", async () => "new")).resolves.toEqual({
      server: o.server,
      endpoint: "/ep",
      nonce: "new",
    });
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops the server and returns no endpoint when the rotation fails", async () => {
    const { opened: o, stop } = opened(true);
    const result = await rotateIfReassigned(o, "old", async () => {
      throw new Error("keychain SECRET");
    });
    expect(result).toEqual({ error: ROTATION_FAILED });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(process.platform === "win32")("sweepStaleEndpointDirs", () => {
  it("removes the empty socket folders of earlier endpoints and keeps the current one and anything else", async () => {
    const base = await mkdtemp(join(tmpdir(), "aks-sweep-"));
    try {
      const current = join(base, `flaks-${"a".repeat(16)}`);
      await mkdir(current, { mode: 0o700 });
      await mkdir(join(base, `flaks-${"b".repeat(16)}`), { mode: 0o700 });
      await mkdir(join(base, `flaks-${"c".repeat(16)}`), { mode: 0o700 });
      await writeFile(join(base, `flaks-${"c".repeat(16)}`, "s.sock"), "");
      await mkdir(join(base, "flaks-other"), { mode: 0o700 });
      await mkdir(join(base, "elsewhere"));
      await symlink(join(base, "elsewhere"), join(base, `flaks-${"d".repeat(16)}`));
      await sweepStaleEndpointDirs(base, current, process.getuid?.());
      expect((await readdir(base)).sort()).toEqual(
        [
          "elsewhere",
          `flaks-${"a".repeat(16)}`,
          `flaks-${"c".repeat(16)}`,
          `flaks-${"d".repeat(16)}`,
          "flaks-other",
        ].sort(),
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("does nothing when the base folder cannot be read", async () => {
    await expect(sweepStaleEndpointDirs(join(tmpdir(), "aks-missing-base-x"), "/nowhere", 0)).resolves.toBeUndefined();
  });
});
