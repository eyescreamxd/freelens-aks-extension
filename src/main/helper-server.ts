import { timingSafeEqual } from "node:crypto";
import { lstat, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  type ExecCredentialStatus,
  type HelperRequest,
  type HelperResponse,
  MAX_REQUEST_BYTES,
} from "../helper/protocol";
import { errorMessage } from "./controller";

export type Resolve = (clusterKey: string) => Promise<ExecCredentialStatus>;

const MAX_ENDPOINT_BYTES = 100;
const REQUEST_IDLE_MS = 10_000;
// Below the helper's 60 s response timeout, so the helper gets an answer instead of timing out.
const REQUEST_DEADLINE_MS = 55_000;
const MIN_NONCE_LENGTH = 32;

/** Builds the local endpoint: a named pipe on Windows, a socket in a private directory on POSIX. */
export function endpointPath(platform: NodeJS.Platform, base: string, endpointId: string): string {
  if (platform === "win32") return `\\\\.\\pipe\\freelens-aks-${endpointId}`;
  const result = path.posix.join(base, `flaks-${endpointId}`, "s.sock");
  if (Buffer.byteLength(result) > MAX_ENDPOINT_BYTES) throw new Error("Endpoint path too long");
  return result;
}

/** Creates the endpoint directory with mode 0700 and checks it is a real directory owned by `uid`. POSIX only. */
export async function prepareEndpointDir(dir: string, uid: number): Promise<"ok" | "unsafe"> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return "unsafe";
  if (stat.uid !== uid) return "unsafe";
  if ((stat.mode & 0o777) !== 0o700) return "unsafe";
  return "ok";
}

export class EndpointInUseError extends Error {
  constructor() {
    super("Endpoint is already in use");
    this.name = "EndpointInUseError";
  }
}

export interface HelperServerDeps {
  endpoint: string;
  getNonce: () => string;
  resolve: Resolve;
  isKnown: (key: string) => boolean;
  watchdogMs?: number;
  /** How long a connection may stay silent before its request line arrives. Default 10 s. */
  idleMs?: number;
  /** Overall time allowed for answering one request. Default 55 s. */
  deadlineMs?: number;
  /** Called when the watchdog cannot listen again; the next tick retries. */
  onError?: (error: unknown) => void;
  /** Called when the watchdog listened again, after a vanished socket file or an earlier failure. */
  onListen?: () => void;
  /**
   * POSIX: recreates and checks the endpoint directory before the watchdog listens again, as at activation. A temp
   * cleaner may have removed it, or something else may sit at its path now.
   */
  prepareDir?: (dir: string) => Promise<"ok" | "unsafe">;
}

function nonceMatches(expected: string, given: string): boolean {
  // An empty or short expected nonce must never authorize anything.
  if (expected.length < MIN_NONCE_LENGTH) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseRequest(line: string): HelperRequest | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return undefined;
    const { nonce, clusterKey } = value as Record<string, unknown>;
    if (typeof nonce !== "string" || typeof clusterKey !== "string") return undefined;
    return { nonce, clusterKey };
  } catch {
    return undefined;
  }
}

/**
 * Probes whether a live server answers on a unix socket path. Only a refused connection proves the file stale; any
 * other failure (a file we may not open, say) counts as live, so the caller moves to a new endpoint instead.
 */
function isLive(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(endpoint);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code !== "ECONNREFUSED"));
  });
}

/** Local server that hands exec credentials to the helper, guarded by a nonce. */
export class HelperServer {
  private server: net.Server | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private stopped = false;
  private check: Promise<void> | undefined;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly deps: HelperServerDeps) {}

  async start(): Promise<void> {
    if (this.server || this.watchdog) throw new Error("Credential server already started");
    this.stopped = false;
    await this.listen();
    if (process.platform === "win32") return;
    this.watchdog = setInterval(() => {
      if (this.check) return;
      this.check = this.checkSocketFile().finally(() => {
        this.check = undefined;
      });
    }, this.deps.watchdogMs ?? 300_000);
    this.watchdog.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
    // Let an in-flight relisten finish first; it closes any server it created after this point.
    await this.check;
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of this.sockets) socket.destroy();
    });
  }

  /** Removes a leftover socket file, but never a live server's, a regular file or a directory. */
  private async removeStaleSocket(): Promise<void> {
    if (process.platform === "win32") return;
    const { endpoint } = this.deps;
    let stat;
    try {
      stat = await lstat(endpoint);
    } catch {
      return;
    }
    if (!stat.isSocket()) return;
    // Unlinking a live server's file would let us listen without EADDRINUSE and orphan that server.
    if (await isLive(endpoint)) throw new EndpointInUseError();
    await unlink(endpoint);
  }

  private async listen(): Promise<void> {
    await this.removeStaleSocket();
    const server = net.createServer((socket) => this.handle(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        reject(error.code === "EADDRINUSE" ? new EndpointInUseError() : error);
      });
      server.listen(this.deps.endpoint, () => {
        server.removeAllListeners("error");
        server.on("error", () => {});
        resolve();
      });
    });
    if (this.stopped) {
      // stop() ran while we were listening: do not leave a credential server behind.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    }
    this.server = server;
  }

  /** Relistens when the socket file vanished, or when an earlier relisten failed. */
  private async checkSocketFile(): Promise<void> {
    if (this.stopped) return;
    const current = this.server;
    if (current) {
      try {
        await lstat(this.deps.endpoint);
        return;
      } catch {
        // The file is gone: a temp cleaner removed it.
      }
      if (this.stopped || this.server !== current) return;
      this.server = undefined;
      await new Promise<void>((resolve) => current.close(() => resolve()));
    }
    if (this.stopped) return;
    try {
      const { prepareDir } = this.deps;
      if (prepareDir && (await prepareDir(path.dirname(this.deps.endpoint))) === "unsafe") {
        throw new Error("Endpoint directory is unsafe");
      }
      if (this.stopped) return;
      await this.listen();
      if (this.server) this.report(() => this.deps.onListen?.());
    } catch (error) {
      // `server` stays undefined, so the next watchdog tick tries again.
      this.report(() => this.deps.onError?.(error));
    }
  }

  private report(callback: () => void): void {
    try {
      callback();
    } catch {
      // A failing reporter must not stop the watchdog.
    }
  }

  private handle(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let done = false;
    let answering = false;
    const idleMs = this.deps.idleMs ?? REQUEST_IDLE_MS;
    const reply = (response: HelperResponse) => {
      if (done) return;
      done = true;
      socket.end(`${JSON.stringify(response)}\n`);
      // A client that never closes its side must not hold the connection forever.
      socket.setTimeout(idleMs, () => socket.destroy());
    };
    socket.setTimeout(idleMs, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      // One request per connection: data after the request line is ignored.
      if (done || answering) return;
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      const lineLength = newline === -1 ? buffer.length : newline;
      if (lineLength > MAX_REQUEST_BYTES) return reply({ ok: false, error: "bad request" });
      if (newline === -1) return;
      answering = true;
      // The request is complete: the idle timer must not cut a slow resolver short.
      socket.setTimeout(0);
      void this.answerWithin(buffer.subarray(0, newline).toString("utf8")).then(reply);
    });
  }

  private async answerWithin(line: string): Promise<HelperResponse> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<HelperResponse>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: "timed out" }), this.deps.deadlineMs ?? REQUEST_DEADLINE_MS);
    });
    try {
      return await Promise.race([this.answer(line), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async answer(line: string): Promise<HelperResponse> {
    const request = parseRequest(line);
    if (!request) return { ok: false, error: "bad request" };
    try {
      if (!nonceMatches(this.deps.getNonce(), request.nonce)) return { ok: false, error: "unauthorized" };
      if (!this.deps.isKnown(request.clusterKey)) return { ok: false, error: "unknown cluster" };
    } catch {
      return { ok: false, error: "credential error" };
    }
    try {
      return { ok: true, status: await this.deps.resolve(request.clusterKey) };
    } catch (error) {
      // Resolver messages are written to be user-facing and free of secrets; their length is bounded too.
      return { ok: false, error: error instanceof Error ? errorMessage(error) : "credential error" };
    }
  }
}
