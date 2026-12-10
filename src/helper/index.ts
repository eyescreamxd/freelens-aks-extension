// Plain Node entry, run as `ELECTRON_RUN_AS_NODE=1 <freelens> helper.mjs` from a kubeconfig exec plugin. It must not
// import `@freelensapp/extensions`, React, mobx or Electron.

import { randomBytes } from "node:crypto";
import {
  type ExecCredentialStatus,
  execCredential,
  type HelperResponse,
  handshakeProof,
  isHex64,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  proofMatches,
} from "./protocol";
import type net from "node:net";

export interface HelperIo {
  connect: (endpoint: string) => net.Socket;
  /**
   * POSIX: whether the socket's folder is a real directory of the current user with mode 0700; "missing" while the
   * server has not created it yet. Windows pipes have no folder: always "ok".
   */
  checkEndpoint: (endpoint: string) => Promise<"ok" | "missing" | "unsafe">;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const CONNECT_DEADLINE_MS = 30_000;
const RETRY_MS = 500;
const RESPONSE_TIMEOUT_MS = 60_000;
/** Consulted only before any byte arrived: nothing secret has been sent then, so trying again is safe. */
const RETRYABLE = new Set(["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET"]);
const MAX_ERROR = 300;

/** Printed whenever the peer has not proved that it knows the cluster key: nothing it sent is shown. */
export const UNVERIFIED =
  "Freelens AKS connector could not be verified. Reconnect the cluster in Freelens; if it persists, restart Freelens.";
export const UNSAFE_ENDPOINT = "Freelens AKS connector endpoint folder is not safe; restart Freelens.";
const INVALID_RESPONSE = "Freelens AKS connector sent an invalid response";
const STATUS_FIELDS = new Set(["token", "clientCertificateData", "clientKeyData", "expirationTimestamp"]);

type Exchange =
  | { kind: "response"; response: HelperResponse }
  | { kind: "retry" }
  | { kind: "failed"; message: string };

/** A status that holds only known non-empty string fields, and a token or a certificate and key pair. */
function toStatus(value: unknown): ExecCredentialStatus | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.some(([k, v]) => !STATUS_FIELDS.has(k) || typeof v !== "string" || v === "")) return undefined;
  const status = value as ExecCredentialStatus;
  if ((status.clientCertificateData === undefined) !== (status.clientKeyData === undefined)) return undefined;
  if (status.token === undefined && status.clientCertificateData === undefined) return undefined;
  if (status.expirationTimestamp !== undefined && Number.isNaN(Date.parse(status.expirationTimestamp))) {
    return undefined;
  }
  return Object.fromEntries(entries) as ExecCredentialStatus;
}

/** A bounded error message without control characters, which could rewrite the terminal. */
function cleanError(value: unknown): string {
  if (typeof value !== "string") return "credential error";
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  if (text === "") return "credential error";
  return text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text;
}

function parseReply(text: string): HelperResponse | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { ok, status, error } = value as Record<string, unknown>;
  if (ok === true) {
    const checked = toStatus(status);
    return checked === undefined ? undefined : { ok: true, status: checked };
  }
  if (ok === false) return { ok: false, error: cleanError(error) };
  return undefined;
}

function parseChallenge(line: string): { sc: string; proof: string } | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return undefined;
    const { sc, proof } = value as Record<string, unknown>;
    return isHex64(sc) && isHex64(proof) ? { sc, proof } : undefined;
  } catch {
    return undefined;
  }
}

/** One connect and handshake attempt; the reply counts only after the server proved it knows the cluster key. */
function exchange(io: HelperIo, endpoint: string, clusterKey: string, k: string): Promise<Exchange> {
  return new Promise((resolve) => {
    let settled = false;
    let verified = false;
    let received = false;
    let buffer = Buffer.alloc(0);
    const cc = randomBytes(32).toString("hex");
    const socket = io.connect(endpoint);
    const finish = (result: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ kind: "failed", message: "Freelens AKS connector did not answer in time" }),
      RESPONSE_TIMEOUT_MS,
    );
    socket.on("data", (chunk: Buffer | string) => {
      received = true;
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      if (verified) {
        if (buffer.length > MAX_RESPONSE_BYTES) finish({ kind: "failed", message: INVALID_RESPONSE });
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) {
        if (buffer.length > MAX_REQUEST_BYTES) finish({ kind: "failed", message: UNVERIFIED });
        return;
      }
      const challenge = parseChallenge(buffer.subarray(0, newline).toString("utf8"));
      if (
        challenge === undefined ||
        !proofMatches(handshakeProof(k, "server", cc, challenge.sc, clusterKey), challenge.proof)
      ) {
        // Whatever the peer sent (an error, a status) is not shown: it has not proved who it is.
        return finish({ kind: "failed", message: UNVERIFIED });
      }
      verified = true;
      buffer = buffer.subarray(newline + 1);
      socket.write(`${JSON.stringify({ proof: handshakeProof(k, "client", cc, challenge.sc, clusterKey) })}\n`);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!received && RETRYABLE.has(error.code ?? "")) return finish({ kind: "retry" });
      finish({ kind: "failed", message: verified ? "Freelens AKS connector connection failed" : UNVERIFIED });
    });
    socket.on("close", () => {
      // Closed before sending anything: a busy or restarting server, not a peer that failed to prove itself.
      if (!verified && !received) return finish({ kind: "retry" });
      if (!verified) return finish({ kind: "failed", message: UNVERIFIED });
      const response = parseReply(buffer.toString("utf8"));
      finish(response === undefined ? { kind: "failed", message: INVALID_RESPONSE } : { kind: "response", response });
    });
    socket.write(`${JSON.stringify({ v: PROTOCOL_VERSION, clusterKey, cc })}\n`);
  });
}

export async function runHelper(
  argv: string[],
  env: Record<string, string | undefined>,
  io: HelperIo,
): Promise<number> {
  if (argv.includes("--self-test")) {
    io.stdout("ok\n");
    return 0;
  }
  const flag = argv.indexOf("--cluster");
  const clusterKey = flag === -1 ? undefined : argv[flag + 1];
  const endpoint = env.FREELENS_AKS_ENDPOINT;
  const k = env.FREELENS_AKS_KEY;
  if (!isHex64(clusterKey) || !endpoint || !isHex64(k)) {
    io.stderr("Freelens AKS connector: missing configuration\n");
    return 1;
  }

  const started = io.now();
  for (;;) {
    const folder = await io.checkEndpoint(endpoint);
    if (folder === "unsafe") {
      io.stderr(`${UNSAFE_ENDPOINT}\n`);
      return 1;
    }
    const result: Exchange = folder === "missing" ? { kind: "retry" } : await exchange(io, endpoint, clusterKey, k);
    if (result.kind === "response") {
      if (result.response.ok) {
        io.stdout(`${JSON.stringify(execCredential(result.response.status))}\n`);
        return 0;
      }
      io.stderr(`${result.response.error}\n`);
      return 1;
    }
    if (result.kind === "failed") {
      io.stderr(`${result.message}\n`);
      return 1;
    }
    if (io.now() - started >= CONNECT_DEADLINE_MS) {
      io.stderr("Freelens AKS connector is not running. Start Freelens and try again.\n");
      return 1;
    }
    await io.sleep(RETRY_MS);
  }
}
