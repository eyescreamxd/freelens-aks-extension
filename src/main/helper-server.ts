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

export type Resolve = (clusterKey: string) => Promise<ExecCredentialStatus>;

const MAX_ENDPOINT_BYTES = 100;
const REQUEST_IDLE_MS = 10_000;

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

interface HelperServerDeps {
  endpoint: string;
  getNonce: () => string;
  resolve: Resolve;
  isKnown: (key: string) => boolean;
  watchdogMs?: number;
}

function nonceMatches(expected: string, given: string): boolean {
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

/** Probes whether a live server answers on a unix socket path. */
function isLive(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(endpoint);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/** Local server that hands exec credentials to the helper, guarded by a nonce. */
export class HelperServer {
  private server: net.Server | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly deps: HelperServerDeps) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.listen();
    if (process.platform === "win32") return;
    this.watchdog = setInterval(() => void this.checkSocketFile(), this.deps.watchdogMs ?? 300_000);
    this.watchdog.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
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
    this.server = server;
  }

  private async checkSocketFile(): Promise<void> {
    if (this.stopped || !this.server) return;
    try {
      await lstat(this.deps.endpoint);
      return;
    } catch {
      // The file is gone: a temp cleaner removed it.
    }
    const old = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => old.close(() => resolve()));
    if (this.stopped) return;
    try {
      await this.listen();
    } catch {
      // Retry on the next tick of the watchdog; `server` stays undefined, so re-arm by listening lazily.
      this.server = old;
    }
  }

  private handle(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let done = false;
    const reply = (response: HelperResponse) => {
      if (done) return;
      done = true;
      socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.setTimeout(REQUEST_IDLE_MS, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      const lineLength = newline === -1 ? buffer.length : newline;
      if (lineLength > MAX_REQUEST_BYTES) return reply({ ok: false, error: "bad request" });
      if (newline === -1) return;
      void this.answer(buffer.subarray(0, newline).toString("utf8")).then(reply);
    });
  }

  private async answer(line: string): Promise<HelperResponse> {
    const request = parseRequest(line);
    if (!request) return { ok: false, error: "bad request" };
    if (!nonceMatches(this.deps.getNonce(), request.nonce)) return { ok: false, error: "unauthorized" };
    if (!this.deps.isKnown(request.clusterKey)) return { ok: false, error: "unknown cluster" };
    try {
      return { ok: true, status: await this.deps.resolve(request.clusterKey) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "credential error" };
    }
  }
}
