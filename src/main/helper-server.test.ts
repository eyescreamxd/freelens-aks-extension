import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkEndpointDir } from "../helper/endpoint-dir";
import { runHelper, UNVERIFIED } from "../helper/index";
import { deriveClusterKey, type HelperResponse, handshakeProof, proofMatches } from "../helper/protocol";
import { EndpointInUseError, endpointPath, HelperServer, OUTDATED_HELPER, prepareEndpointDir } from "./helper-server";

const posix = process.platform !== "win32";
const tmpDirs: string[] = [];
const servers: HelperServer[] = [];
const NONCE = "a".repeat(64);
const KNOWN = "1".repeat(64);
const OTHER = "2".repeat(64);
const keyOf = (clusterKey: string, nonce = NONCE): string => deriveClusterKey(nonce, clusterKey);

function makeEndpoint(): string {
  if (!posix) return `\\\\.\\pipe\\freelens-aks-test-${randomBytes(6).toString("hex")}`;
  // mkdtemp creates the folder with mode 0700, as the helper requires.
  const dir = mkdtempSync(join(tmpdir(), "flt-"));
  tmpDirs.push(dir);
  return join(dir, "s.sock");
}

/** Sends raw bytes and collects everything until the server closes. */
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

interface Handshake {
  /** The server's first line, as sent. */
  challenge: string;
  /** Whether the server's proof matches `k`. */
  serverProved: boolean;
  /** The proof this client sent. */
  sentProof: string;
  /** Everything after the challenge, until the server closed. */
  reply: string;
}

/** A helper-side client: says hello, answers the challenge with `k` (or `proof`), then reads the reply. */
function handshake(
  endpoint: string,
  opts: { clusterKey?: string; k?: string; proof?: string; split?: boolean; extra?: boolean } = {},
): Promise<Handshake> {
  const clusterKey = opts.clusterKey ?? KNOWN;
  const k = opts.k ?? keyOf(clusterKey);
  const cc = randomBytes(32).toString("hex");
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let data = "";
    let challenge: string | undefined;
    let serverProved = false;
    let sentProof = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
      if (challenge !== undefined) return;
      const newline = data.indexOf("\n");
      if (newline === -1) return;
      challenge = data.slice(0, newline);
      data = data.slice(newline + 1);
      const parsed = JSON.parse(challenge) as { sc?: string; proof?: string };
      if (parsed.sc === undefined) return;
      serverProved = proofMatches(handshakeProof(k, "server", cc, parsed.sc, clusterKey), parsed.proof);
      sentProof = opts.proof ?? handshakeProof(k, "client", cc, parsed.sc, clusterKey);
      const line = `${JSON.stringify({ proof: sentProof })}\n`;
      socket.write(line);
      if (opts.extra) setTimeout(() => socket.write(line), 20);
    });
    socket.on("error", reject);
    socket.on("close", () => resolve({ challenge: challenge ?? data, serverProved, sentProof, reply: data }));
    const hello = `${JSON.stringify({ v: 2, clusterKey, cc })}\n`;
    if (opts.split) {
      socket.write(hello.slice(0, 10));
      setTimeout(() => socket.write(hello.slice(10)), 20);
    } else {
      socket.write(hello);
    }
  });
}

async function call(endpoint: string, opts: Parameters<typeof handshake>[1] = {}): Promise<HelperResponse> {
  const { reply } = await handshake(endpoint, opts);
  expect(reply.endsWith("\n")).toBe(true);
  return JSON.parse(reply) as HelperResponse;
}

function makeServer(overrides: Partial<ConstructorParameters<typeof HelperServer>[0]> = {}) {
  const resolve = vi.fn(async (_key: string) => ({ token: "t0k", expirationTimestamp: "2030-01-01T00:00:00Z" }));
  const endpoint = overrides.endpoint ?? makeEndpoint();
  const server = new HelperServer({
    endpoint,
    getNonce: () => NONCE,
    resolve,
    isKnown: (key) => key === KNOWN,
    ...overrides,
  });
  servers.push(server);
  return { server, resolve, endpoint };
}

/** Runs the real helper against `endpoint` with real I/O; returns exit code and output. */
async function runRealHelper(endpoint: string, clusterKey: string, k: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runHelper(
    ["--cluster", clusterKey],
    { FREELENS_AKS_ENDPOINT: endpoint, FREELENS_AKS_KEY: k },
    {
      connect: (at) => net.connect(at),
      checkEndpoint: (at) => checkEndpointDir(at, process.platform, process.getuid?.()),
      stdout: (s) => void out.push(s),
      stderr: (s) => void err.push(s),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    },
  );
  return { code, out: out.join(""), err: err.join("") };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("HelperServer", () => {
  it("answers ok with the resolved status after a mutual proof", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    const result = await handshake(endpoint);
    expect(result.serverProved).toBe(true);
    expect(JSON.parse(result.reply)).toEqual({
      ok: true,
      status: { token: "t0k", expirationTimestamp: "2030-01-01T00:00:00Z" },
    });
    expect(resolve).toHaveBeenCalledWith(KNOWN);
  });

  it("rejects a proof made with a key of another nonce, without calling resolve", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    const result = await handshake(endpoint, { k: keyOf(KNOWN, "b".repeat(64)) });
    expect(result.serverProved).toBe(false);
    expect(JSON.parse(result.reply)).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("answers an unknown cluster like a wrong key: the same challenge shape, then unauthorized", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    const known = await handshake(endpoint, { k: keyOf(KNOWN, "b".repeat(64)) });
    const unknown = await handshake(endpoint, { clusterKey: OTHER });
    for (const result of [known, unknown]) {
      expect(Object.keys(JSON.parse(result.challenge)).sort()).toEqual(["proof", "sc"]);
      expect(result.challenge).toMatch(/^\{"sc":"[0-9a-f]{64}","proof":"[0-9a-f]{64}"\}$/);
      expect(result.serverProved).toBe(false);
      expect(JSON.parse(result.reply)).toEqual({ ok: false, error: "unauthorized" });
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("refuses the per-cluster key of one cluster for another", async () => {
    const { server, resolve, endpoint } = makeServer({ isKnown: (key) => key === KNOWN || key === OTHER });
    await server.start();
    expect(await call(endpoint, { clusterKey: OTHER, k: keyOf(KNOWN) })).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).not.toHaveBeenCalled();
    expect(await call(endpoint, { clusterKey: OTHER })).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledWith(OTHER);
  });

  it("refuses a client proof replayed on a new connection", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    const first = await handshake(endpoint);
    expect(JSON.parse(first.reply)).toMatchObject({ ok: true });
    const replay = await handshake(endpoint, { proof: first.sentProof });
    expect(JSON.parse(replay.reply)).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("refuses a request of the first protocol, which sent the nonce, without echoing it", async () => {
    const { server, resolve, endpoint } = makeServer();
    await server.start();
    const raw = await ask(endpoint, `${JSON.stringify({ nonce: NONCE, clusterKey: KNOWN })}\n`);
    expect(JSON.parse(raw)).toEqual({ ok: false, error: OUTDATED_HELPER });
    expect(raw).not.toContain(NONCE);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("passes the message of a resolver error through", async () => {
    const { server, endpoint } = makeServer({
      resolve: async () => {
        throw new Error("Sign in to Azure again");
      },
    });
    await server.start();
    expect(await call(endpoint)).toEqual({ ok: false, error: "Sign in to Azure again" });
  });

  it("answers bad request for invalid JSON, wrong shape and oversized input", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    const bad = { ok: false, error: "bad request" };
    expect(JSON.parse(await ask(endpoint, "not json\n"))).toEqual(bad);
    expect(JSON.parse(await ask(endpoint, `${JSON.stringify({ v: 2, clusterKey: "known", cc: KNOWN })}\n`))).toEqual(
      bad,
    );
    expect(JSON.parse(await ask(endpoint, `${JSON.stringify({ v: 3, clusterKey: KNOWN, cc: KNOWN })}\n`))).toEqual(bad);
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
    expect(await call(endpoint)).toEqual({ ok: true, status: { token: "slow" } });
  });

  it("answers timed out when the resolver exceeds the deadline", async () => {
    const { server, endpoint } = makeServer({
      deadlineMs: 50,
      resolve: () => new Promise(() => {}),
    });
    await server.start();
    expect(await call(endpoint)).toEqual({ ok: false, error: "timed out" });
  });

  it("answers unauthorized when getNonce throws", async () => {
    const { server, endpoint } = makeServer({
      getNonce: () => {
        throw new Error("store broke with secret");
      },
    });
    await server.start();
    expect(await call(endpoint)).toEqual({ ok: false, error: "unauthorized" });
  });

  it("never authorizes a key derived from an empty nonce", async () => {
    const { server, resolve, endpoint } = makeServer({ getNonce: () => "" });
    await server.start();
    expect(await call(endpoint, { k: keyOf(KNOWN, "") })).toEqual({ ok: false, error: "unauthorized" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("closes a connection whose proof does not arrive within the handshake deadline, even when bytes trickle", async () => {
    const { server, endpoint } = makeServer({ handshakeMs: 150, idleMs: 1000 });
    await server.start();
    const started = Date.now();
    const closed = await new Promise<string>((resolve) => {
      const socket = net.connect(endpoint);
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("error", () => undefined);
      const trickle = setInterval(() => socket.write("x"), 20);
      socket.on("close", () => {
        clearInterval(trickle);
        resolve(data);
      });
      socket.write(`${JSON.stringify({ v: 2, clusterKey: KNOWN, cc: KNOWN })}\n`);
    });
    expect(Date.now() - started).toBeLessThan(900);
    expect(closed).toMatch(/^\{"sc":/);
  });

  it("serves no more unproven connections at once than its cap", async () => {
    const { server, endpoint } = makeServer({ maxPending: 1, handshakeMs: 2000 });
    await server.start();
    const holder = net.connect(endpoint);
    holder.on("error", () => undefined);
    await new Promise((r) => holder.once("connect", r));
    await new Promise((r) => setTimeout(r, 50));
    try {
      const second = await ask(endpoint, `${JSON.stringify({ v: 2, clusterKey: KNOWN, cc: KNOWN })}\n`).catch(() => "");
      expect(second).toBe("");
    } finally {
      holder.destroy();
    }
  });

  it("does not count a proven connection waiting for its answer against the cap", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const resolve = vi.fn(async () => {
      const n = ++calls;
      if (n === 1) await gate;
      return { token: `t${n}` };
    });
    const { server, endpoint } = makeServer({ maxPending: 1, resolve });
    await server.start();
    const first = call(endpoint);
    while (resolve.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    try {
      expect(await call(endpoint)).toEqual({ ok: true, status: { token: "t2" } });
    } finally {
      release();
    }
    expect(await first).toEqual({ ok: true, status: { token: "t1" } });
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
    expect(await call(endpoint)).toMatchObject({ ok: true });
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
    expect(await call(first.endpoint)).toMatchObject({ ok: true });
  });

  it.skipIf(!posix)("listens again when the watchdog finds the socket file gone", async () => {
    const { server, endpoint } = makeServer({ watchdogMs: 50 });
    await server.start();
    rmSync(endpoint);
    await new Promise((r) => setTimeout(r, 300));
    expect(await call(endpoint)).toMatchObject({ ok: true });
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
    expect(await call(endpoint)).toMatchObject({ ok: true });
  });

  it("stop closes the server", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    await server.stop();
    await expect(ask(endpoint, "x\n")).rejects.toThrow();
  });
});

describe("helper and server together", () => {
  it("hands the resolved credential to the real helper", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    const result = await runRealHelper(endpoint, KNOWN, keyOf(KNOWN));
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out).status).toEqual({ token: "t0k", expirationTimestamp: "2030-01-01T00:00:00Z" });
  });

  it("gives a squatting listener no secret, and the helper rejects its forged reply", async () => {
    const endpoint = makeEndpoint();
    const received: string[] = [];
    const squatter = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received.push(chunk);
        socket.end(`${JSON.stringify({ ok: true, status: { token: "DUMMY" } })}\n`);
      });
    });
    await new Promise<void>((resolve) => squatter.listen(endpoint, resolve));
    try {
      const k = keyOf(KNOWN);
      const result = await runRealHelper(endpoint, KNOWN, k);
      expect(result).toEqual({ code: 1, out: "", err: `${UNVERIFIED}\n` });
      const seen = received.join("");
      expect(seen).not.toBe("");
      expect(seen).not.toContain(k);
      expect(seen).not.toContain(NONCE);
      expect(Object.keys(JSON.parse(seen.trim())).sort()).toEqual(["cc", "clusterKey", "v"]);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  });

  it("does not let the key of one cluster fetch another's credential", async () => {
    const { server, resolve, endpoint } = makeServer({ isKnown: (key) => key === KNOWN || key === OTHER });
    await server.start();
    const result = await runRealHelper(endpoint, OTHER, keyOf(KNOWN));
    expect(result).toEqual({ code: 1, out: "", err: `${UNVERIFIED}\n` });
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("HelperServer robustness", () => {
  it("answers a hello split across several writes", async () => {
    const { server, endpoint } = makeServer();
    await server.start();
    expect(await call(endpoint, { split: true })).toMatchObject({ ok: true });
  });

  it("resolves once when more data follows the proof line", async () => {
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
    const answered = call(endpoint, { extra: true });
    await new Promise((r) => setTimeout(r, 60));
    release();
    expect(await answered).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("caps a long resolver message", async () => {
    const { server, endpoint } = makeServer({
      resolve: async () => {
        throw new Error("x".repeat(5000));
      },
    });
    await server.start();
    const response = await call(endpoint);
    expect(response.ok).toBe(false);
    expect((response as { error: string }).error.length).toBeLessThanOrEqual(300);
  });

  it("never sends the nonce or a cluster key on any path", async () => {
    const nonce = "f".repeat(64);
    const { server, endpoint } = makeServer({
      getNonce: () => nonce,
      resolve: async () => {
        throw new Error("No access to this cluster's configuration");
      },
    });
    await server.start();
    for (const clusterKey of [KNOWN, OTHER]) {
      const k = keyOf(clusterKey, nonce);
      const { challenge, reply } = await handshake(endpoint, { clusterKey, k });
      for (const secret of [nonce, k]) expect(challenge + reply).not.toContain(secret);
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
      socket.write(`${JSON.stringify({ v: 1 })}\n`);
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
    expect(await call(endpoint)).toMatchObject({ ok: true });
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
