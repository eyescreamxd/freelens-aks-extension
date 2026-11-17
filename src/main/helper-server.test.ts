import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EndpointInUseError, endpointPath, HelperServer, prepareEndpointDir } from "./helper-server";

import type { HelperResponse } from "../helper/protocol";

const posix = process.platform !== "win32";
const tmpDirs: string[] = [];
const servers: HelperServer[] = [];
const NONCE = "a".repeat(64);

function makeEndpoint(): string {
  if (!posix) return `\\\\.\\pipe\\freelens-aks-test-${randomBytes(6).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "flt-"));
  tmpDirs.push(dir);
  return join(dir, "s.sock");
}

function ask(endpoint: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(data));
    socket.write(line);
  });
}

async function call(endpoint: string, nonce: string, clusterKey: string): Promise<HelperResponse> {
  const raw = await ask(endpoint, `${JSON.stringify({ nonce, clusterKey })}\n`);
  expect(raw.endsWith("\n")).toBe(true);
  return JSON.parse(raw) as HelperResponse;
}

function makeServer(overrides: Partial<ConstructorParameters<typeof HelperServer>[0]> = {}) {
  const resolve = vi.fn(async (_key: string) => ({ token: "t0k", expirationTimestamp: "2030-01-01T00:00:00Z" }));
  const endpoint = overrides.endpoint ?? makeEndpoint();
  const server = new HelperServer({
    endpoint,
    getNonce: () => NONCE,
    resolve,
    isKnown: (key) => key === "known",
    ...overrides,
  });
  servers.push(server);
  return { server, resolve, endpoint };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("HelperServer", () => {
  it("answers ok with the resolved status for a valid nonce and known key", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toEqual({
      ok: true,
      status: { token: "t0k", expirationTimestamp: "2030-01-01T00:00:00Z" },
    });
    expect(resolve).toHaveBeenCalledWith("known");
  });

  it("rejects a wrong nonce without calling resolve", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    expect(await call(endpoint, "b".repeat(64), "known")).toEqual({ ok: false, error: "unauthorized" });
    expect(await call(endpoint, "short", "known")).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects an unknown cluster", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    expect(await call(endpoint, NONCE, "other")).toEqual({ ok: false, error: "unknown cluster" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("passes the message of a resolver error through", async () => {
    const { server, endpoint } = makeServer({
      resolve: async () => {
        throw new Error("Sign in to Azure again");
      },
    });
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toEqual({ ok: false, error: "Sign in to Azure again" });
  });

  it("answers bad request for invalid JSON, wrong shape and oversized input", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    const bad = { ok: false, error: "bad request" };
    expect(JSON.parse(await ask(endpoint, "not json\n"))).toEqual(bad);
    expect(JSON.parse(await ask(endpoint, `${JSON.stringify({ nonce: 1, clusterKey: "known" })}\n`))).toEqual(bad);
    expect(JSON.parse(await ask(endpoint, `${"x".repeat(5000)}\n`))).toEqual(bad);
  });

  it("answers a resolver slower than the idle timeout", async () => {
    const { server, endpoint } = makeServer({
      idleMs: 50,
      resolve: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { token: "slow" };
      },
    });
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toEqual({ ok: true, status: { token: "slow" } });
  });

  it("answers timed out when the resolver exceeds the deadline", async () => {
    const { server, endpoint } = makeServer({
      deadlineMs: 50,
      resolve: () => new Promise(() => {}),
    });
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toEqual({ ok: false, error: "timed out" });
  });

  it("answers credential error when getNonce throws", async () => {
    const { server, endpoint } = makeServer({
      getNonce: () => {
        throw new Error("store broke with secret");
      },
    });
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toEqual({ ok: false, error: "credential error" });
  });

  it("never authorizes an empty client nonce against an empty expected nonce", async () => {
    const { server, resolve, endpoint } = makeServer({ getNonce: () => "" });
    await server.start();
    expect(await call(endpoint, "", "known")).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it.skipIf(!posix)("does not leave a server listening when stop races the watchdog", async () => {
    const { server, endpoint } = makeServer({ watchdogMs: 5 });
    await server.start();
    rmSync(endpoint);
    await new Promise((r) => setTimeout(r, 7));
    await server.stop();
    await new Promise((r) => setTimeout(r, 50));
    await expect(ask(endpoint, "x\n")).rejects.toThrow();
  });

  it("never echoes the nonce in an error", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    const raw = await ask(endpoint, `${JSON.stringify({ nonce: "secret-nonce-value", clusterKey: "known" })}\n`);
    expect(raw).not.toContain("secret-nonce-value");
  });

  it.skipIf(!posix)("starts over a stale socket file left by a killed process", async () => {
    const endpoint = makeEndpoint();
    const child = spawn(
      process.execPath,
      ["-e", `require("net").createServer().listen(process.argv[1], () => console.log("up"))`, endpoint],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(existsSync(endpoint)).toBe(true);
    const { server } = makeServer({ endpoint });
    await server.start();
    expect(await call(endpoint, NONCE, "known")).toMatchObject({ ok: true });
  });

  it.skipIf(!posix)("does not unlink a regular file at the endpoint", async () => {
    const endpoint = makeEndpoint();
    writeFileSync(endpoint, "data");
    const { server } = makeServer({ endpoint });
    await expect(server.start()).rejects.toThrow();
    expect(existsSync(endpoint)).toBe(true);
  });

  it("throws EndpointInUseError for a second server on the same endpoint", async () => {
    const first = makeServer();
    await first.server.start();
    const second = makeServer({ endpoint: first.endpoint });
    await expect(second.server.start()).rejects.toBeInstanceOf(EndpointInUseError);
    // The first server still works.
    expect(await call(first.endpoint, NONCE, "known")).toMatchObject({ ok: true });
  });

  it.skipIf(!posix)("listens again when the watchdog finds the socket file gone", async () => {
    const { server, endpoint } = makeServer({ watchdogMs: 50 });
    await server.start();
    rmSync(endpoint);
    await new Promise((r) => setTimeout(r, 300));
    expect(await call(endpoint, NONCE, "known")).toMatchObject({ ok: true });
  });

  it.skipIf(!posix)("reports a failed relisten through onError and keeps retrying", async () => {
    const onError = vi.fn();
    const { server, endpoint } = makeServer({ watchdogMs: 30, onError });
    await server.start();
    // The whole directory is gone, so listen fails with ENOENT until it comes back.
    rmSync(join(endpoint, ".."), { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(onError).toHaveBeenCalled();
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    mkdirSync(join(endpoint, ".."), { recursive: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(await call(endpoint, NONCE, "known")).toMatchObject({ ok: true });
  });

  it("stop closes the server", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    await server.stop();
    await expect(ask(endpoint, "x\n")).rejects.toThrow();
  });
});

describe("HelperServer robustness", () => {
  it("answers a request line split across several writes", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    const line = `${JSON.stringify({ nonce: NONCE, clusterKey: "known" })}\n`;
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(endpoint);
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(data));
      socket.write(line.slice(0, 10));
      setTimeout(() => socket.write(line.slice(10)), 20);
    });
    expect(JSON.parse(raw)).toMatchObject({ ok: true });
  });

  it("resolves once when more data follows the request line", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const resolve = vi.fn(async () => {
      await gate;
      return { token: "t0k" };
    });
    const { server, endpoint } = makeServer({ resolve });
    await server.start();
    const line = `${JSON.stringify({ nonce: NONCE, clusterKey: "known" })}\n`;
    const answered = new Promise<string>((done, reject) => {
      const socket = net.connect(endpoint);
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("error", reject);
      socket.on("close", () => done(data));
      socket.write(line);
      setTimeout(() => socket.write(line), 20);
    });
    await new Promise((r) => setTimeout(r, 60));
    release();
    expect(JSON.parse(await answered)).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("caps a long resolver message", async () => {
    const { server, endpoint } = makeServer({
      resolve: async () => {
        throw new Error("x".repeat(5000));
      },
    });
    await server.start();
    const response = await call(endpoint, NONCE, "known");
    expect(response.ok).toBe(false);
    expect((response as { error: string }).error.length).toBeLessThanOrEqual(300);
  });

  it("never echoes the nonce on any failure path", async () => {
    const nonce = "f".repeat(64);
    const { server, endpoint } = makeServer({
      getNonce: () => nonce,
      resolve: async () => {
        throw new Error("No access to this cluster's configuration");
      },
    });
    await server.start();
    for (const key of ["known", "unknown"]) {
      expect(await ask(endpoint, `${JSON.stringify({ nonce, clusterKey: key })}\n`)).not.toContain(nonce);
    }
    expect(await ask(endpoint, `{"nonce":"${nonce}"}\n`)).not.toContain(nonce);
  });

  it("closes a connection the client keeps half open after the reply", async () => {
    const { server, endpoint } = makeServer({ idleMs: 50 });
    await server.start();
    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ path: endpoint, allowHalfOpen: true });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(true));
      socket.resume();
      socket.write(`${JSON.stringify({ nonce: NONCE, clusterKey: "known" })}\n`);
      // The client keeps its side open. Writing well after the idle time finds the server side gone.
      socket.once("end", () => setTimeout(() => socket.write("still here\n"), 300));
      setTimeout(() => resolve(false), 2000);
    });
    expect(closed).toBe(true);
  });

  it("refuses a second start instead of leaking a server", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    await expect(server.start()).rejects.toThrow("already started");
    await server.stop();
    await expect(ask(endpoint, "x\n")).rejects.toThrow();
  });

  it.skipIf(!posix)("reports a watchdog relisten through onListen", async () => {
    const onListen = vi.fn();
    const { server, endpoint } = makeServer({ watchdogMs: 30, onListen });
    await server.start();
    expect(onListen).not.toHaveBeenCalled();
    rmSync(endpoint);
    await new Promise((r) => setTimeout(r, 200));
    expect(onListen).toHaveBeenCalled();
  });

  it.skipIf(!posix || process.getuid?.() === 0)("keeps a socket file it cannot probe for another reason", async () => {
    const endpoint = makeEndpoint();
    const child = spawn(
      process.execPath,
      ["-e", `require("net").createServer().listen(process.argv[1], () => console.log("up"))`, endpoint],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    try {
      // A live server whose file refuses us (EACCES) is not proven dead: its file must survive.
      chmodSync(endpoint, 0);
      const { server } = makeServer({ endpoint });
      await expect(server.start()).rejects.toBeInstanceOf(EndpointInUseError);
      expect(existsSync(endpoint)).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("HelperServer watchdog directory check", () => {
  it("does not listen again when the endpoint directory is unsafe", async () => {
    const onError = vi.fn();
    const onListen = vi.fn();
    const prepareDir = vi.fn(async () => "unsafe" as const);
    const { server, endpoint } = makeServer({ watchdogMs: 30, onError, onListen, prepareDir });
    await server.start();
    if (posix) rmSync(endpoint);
    else (server as unknown as { server?: net.Server }).server?.close();
    await new Promise((r) => setTimeout(r, 200));
    if (!posix) {
      // Windows has no watchdog; drive one check by hand.
      (server as unknown as { server?: net.Server }).server = undefined;
      await (server as unknown as { checkSocketFile(): Promise<void> }).checkSocketFile();
    }
    expect(prepareDir).toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Endpoint directory is unsafe" }));
    expect(onListen).not.toHaveBeenCalled();
    await expect(ask(endpoint, "x\n")).rejects.toThrow();
  });

  it("reports a prepareDir failure through onError", async () => {
    const onError = vi.fn();
    const prepareDir = vi.fn(async () => {
      throw new Error("EACCES");
    });
    const { server } = makeServer({ onError, prepareDir });
    await server.start();
    (server as unknown as { server?: net.Server }).server?.close();
    (server as unknown as { server?: net.Server }).server = undefined;
    await (server as unknown as { checkSocketFile(): Promise<void> }).checkSocketFile();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "EACCES" }));
  });

  it.skipIf(!posix)("recreates a removed endpoint directory with mode 0700 and answers again", async () => {
    const onListen = vi.fn();
    const uid = process.getuid?.() ?? 0;
    const { server, endpoint } = makeServer({
      watchdogMs: 30,
      onListen,
      prepareDir: (dir) => prepareEndpointDir(dir, uid),
    });
    await server.start();
    rmSync(join(endpoint, ".."), { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(onListen).toHaveBeenCalled();
    expect(statSync(join(endpoint, "..")).mode & 0o777).toBe(0o700);
    expect(await call(endpoint, NONCE, "known")).toMatchObject({ ok: true });
  });

  it.skipIf(!posix)("does not listen in a directory replaced by one with mode 0777", async () => {
    const onError = vi.fn();
    const uid = process.getuid?.() ?? 0;
    const { server, endpoint } = makeServer({
      watchdogMs: 30,
      onError,
      prepareDir: (dir) => prepareEndpointDir(dir, uid),
    });
    await server.start();
    const dir = join(endpoint, "..");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    await new Promise((r) => setTimeout(r, 200));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Endpoint directory is unsafe" }));
    expect(existsSync(endpoint)).toBe(false);
  });
});

describe("endpointPath", () => {
  it("builds the Windows pipe name", () => {
    expect(endpointPath("win32", "C:\\ignored", "0123456789abcdef")).toBe("\\\\.\\pipe\\freelens-aks-0123456789abcdef");
  });

  it("builds the POSIX socket path", () => {
    expect(endpointPath("linux", "/run/user/1000", "0123456789abcdef")).toBe(
      "/run/user/1000/flaks-0123456789abcdef/s.sock",
    );
  });

  it("rejects a path longer than 100 bytes", () => {
    expect(() => endpointPath("darwin", "/x".repeat(60), "0123456789abcdef")).toThrow("Endpoint path too long");
  });
});

describe.skipIf(!posix)("prepareEndpointDir", () => {
  const uid = () => process.getuid!();

  it("accepts a fresh 0700 directory owned by the uid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fld-"));
    tmpDirs.push(dir);
    expect(await prepareEndpointDir(join(dir, "sub", "ep"), uid())).toBe("ok");
  });

  it("rejects a symlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fld-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "real"), { mode: 0o700 });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    expect(await prepareEndpointDir(join(dir, "link"), uid())).toBe("unsafe");
  });

  it("rejects a directory with mode 0755", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fld-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "open"), { mode: 0o755 });
    expect(await prepareEndpointDir(join(dir, "open"), uid())).toBe("unsafe");
  });

  it("rejects a foreign uid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fld-"));
    tmpDirs.push(dir);
    expect(await prepareEndpointDir(join(dir, "ep"), uid() + 1)).toBe("unsafe");
  });
});
