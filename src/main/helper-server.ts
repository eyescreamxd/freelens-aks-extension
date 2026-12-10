import { randomBytes } from "node:crypto";
import { lstat, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  deriveClusterKey,
  type ExecCredentialStatus,
  type HelperResponse,
  handshakeProof,
  isHex64,
  MAX_REQUEST_BYTES,
  PROTOCOL_VERSION,
  proofMatches,
} from "../helper/protocol";
import { errorMessage } from "./controller";

export type Resolve = (clusterKey: string) => Promise<ExecCredentialStatus>;

const MAX_ENDPOINT_BYTES = 100;
const REQUEST_IDLE_MS = 10_000;
/** From connect until the helper's proof: an honest helper answers the challenge at once. */
const HANDSHAKE_DEADLINE_MS = 10_000;
// Below the helper's 60 s response timeout, so the helper gets an answer instead of timing out.
const REQUEST_DEADLINE_MS = 55_000;
/**
 * Connections that have not proved themselves yet, served at once; more are closed at once and the helper retries.
 * Proven connections waiting for their answer do not count.
 */
const MAX_PENDING = 16;
const MIN_NONCE_LENGTH = 32;

/** The answer to a request of the first protocol, which sent the nonce itself. */
export const OUTDATED_HELPER = "Outdated AKS connector kubeconfig: reconnect the cluster from Freelens";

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
  /** How long a connection may stay silent while it has a line to send. Default 10 s. */
  idleMs?: number;
  /** From connect until the helper's proof has arrived. Default 10 s. */
  handshakeMs?: number;
  /** Overall time allowed for answering one request once the helper proved itself. Default 55 s. */
  deadlineMs?: number;
  /** Unproven connections served at once; more are closed and the helper retries. Default 16. */
  maxPending?: number;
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

type Hello = { kind: "hello"; clusterKey: string; cc: string } | { kind: "outdated" } | { kind: "bad" };

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseHello(line: string): Hello {
  const value = parseLine(line);
  if (value === undefined) return { kind: "bad" };
  if ("nonce" in value) return { kind: "outdated" };
  const { v, clusterKey, cc } = value;
  if (v !== PROTOCOL_VERSION || !isHex64(clusterKey) || !isHex64(cc)) return { kind: "bad" };
  return { kind: "hello", clusterKey, cc };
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

/**
 * Local server that hands exec credentials to the helper after a mutual proof of the per-cluster key (see
 * `../helper/protocol`). Nothing secret crosses the connection before the helper proved itself.
 */
export class HelperServer {
  private server: net.Server | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private stopped = false;
  private check: Promise<void> | undefined;
  private readonly sockets = new Set<net.Socket>();
  /** Connections still in the handshake. */
  private pending = 0;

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

  /**
   * The per-cluster key the helper must prove. For an unknown cluster, or without a usable nonce, a random key: the
   * challenge then looks the same, so a peer learns nothing about which clusters exist, and its proof fails.
   */
  private keyFor(clusterKey: string): string {
    try {
      const nonce = this.deps.getNonce();
      if (nonce.length >= MIN_NONCE_LENGTH && this.deps.isKnown(clusterKey)) return deriveClusterKey(nonce, clusterKey);
    } catch {
      // Fall through to a key nobody has.
    }
    return randomBytes(32).toString("hex");
  }

  private handle(socket: net.Socket): void {
    if (this.pending >= (this.deps.maxPending ?? MAX_PENDING)) {
      socket.destroy();
      return;
    }
    this.pending++;
    let counted = true;
    const leaveHandshake = () => {
      if (!counted) return;
      counted = false;
      this.pending--;
    };
    this.sockets.add(socket);
    socket.once("close", () => {
      this.sockets.delete(socket);
      leaveHandshake();
    });
    let buffer = Buffer.alloc(0);
    let step: "hello" | "proof" | "answering" | "done" = "hello";
    let expected: { clusterKey: string; clientProof: string } | undefined;
    const idleMs = this.deps.idleMs ?? REQUEST_IDLE_MS;
    // Absolute: a peer that trickles bytes cannot keep the handshake open past it.
    const handshake = setTimeout(() => socket.destroy(), this.deps.handshakeMs ?? HANDSHAKE_DEADLINE_MS);
    socket.once("close", () => clearTimeout(handshake));
    const reply = (response: HelperResponse) => {
      if (step === "done") return;
      step = "done";
      leaveHandshake();
      clearTimeout(handshake);
      socket.end(`${JSON.stringify(response)}\n`);
      // A client that never closes its side must not hold the connection forever.
      socket.setTimeout(idleMs, () => socket.destroy());
    };
    socket.setTimeout(idleMs, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      // One request per connection: data after the proof line is ignored.
      if (step === "answering" || step === "done") return;
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      const lineLength = newline === -1 ? buffer.length : newline;
      if (lineLength > MAX_REQUEST_BYTES) return reply({ ok: false, error: "bad request" });
      if (newline === -1) return;
      const line = buffer.subarray(0, newline).toString("utf8");
      buffer = buffer.subarray(newline + 1);

      if (step === "hello") {
        const hello = parseHello(line);
        if (hello.kind === "outdated") return reply({ ok: false, error: OUTDATED_HELPER });
        if (hello.kind === "bad") return reply({ ok: false, error: "bad request" });
        const k = this.keyFor(hello.clusterKey);
        const sc = randomBytes(32).toString("hex");
        expected = {
          clusterKey: hello.clusterKey,
          clientProof: handshakeProof(k, "client", hello.cc, sc, hello.clusterKey),
        };
        step = "proof";
        socket.write(`${JSON.stringify({ sc, proof: handshakeProof(k, "server", hello.cc, sc, hello.clusterKey) })}\n`);
        return;
      }

      const proof = parseLine(line)?.proof;
      if (expected === undefined || !proofMatches(expected.clientProof, proof)) {
        return reply({ ok: false, error: "unauthorized" });
      }
      step = "answering";
      leaveHandshake();
      clearTimeout(handshake);
      // The helper proved itself: the idle timer must not cut a slow resolver short.
      socket.setTimeout(0);
      void this.answerWithin(expected.clusterKey).then(reply);
    });
  }

  private async answerWithin(clusterKey: string): Promise<HelperResponse> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<HelperResponse>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: "timed out" }), this.deps.deadlineMs ?? REQUEST_DEADLINE_MS);
    });
    try {
      return await Promise.race([this.answer(clusterKey), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async answer(clusterKey: string): Promise<HelperResponse> {
    try {
      return { ok: true, status: await this.deps.resolve(clusterKey) };
    } catch (error) {
      // Resolver messages are written to be user-facing and free of secrets; their length is bounded too.
      return { ok: false, error: error instanceof Error ? errorMessage(error) : "credential error" };
    }
  }
}
