// Wire protocol between the exec helper and the extension's HelperServer. It is bundled into the plain-Node helper,
// so it must not import `@freelensapp/extensions`, React, mobx or Electron.
//
// One connection, JSON lines, nothing secret in clear. The kubeconfig of a cluster carries only its per-cluster key
// `k = HMAC-SHA256(nonce, "flaks-cluster-key-v1" || clusterKey)`, never the nonce:
//   1. helper -> server: {v: 2, clusterKey, cc}              cc: 32 random bytes, hex
//   2. server -> helper: {sc, proof: HMAC(k, "server" || cc || sc || clusterKey)}
//   3. the helper checks the proof and stops on a mismatch: whoever answered does not know k
//   4. helper -> server: {proof: HMAC(k, "client" || cc || sc || clusterKey)}
//   5. server -> helper: {ok: true, status} | {ok: false, error}
// cc, sc and clusterKey are each 64 hex characters, so the concatenations are unambiguous.

import { createHmac, timingSafeEqual } from "node:crypto";

export const PROTOCOL_VERSION = 2;

const HEX64 = /^[0-9a-f]{64}$/;

/** 64 lowercase hex characters: a cluster key, a challenge, a proof or a per-cluster key. */
export function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

export interface ExecCredentialStatus {
  token?: string;
  clientCertificateData?: string;
  clientKeyData?: string;
  expirationTimestamp?: string;
}

export type HelperResponse = { ok: true; status: ExecCredentialStatus } | { ok: false; error: string };

/** Largest line the server accepts, and largest challenge the helper accepts, in bytes. */
export const MAX_REQUEST_BYTES = 4096;

/** Largest final reply the helper accepts, in bytes. */
export const MAX_RESPONSE_BYTES = 65_536;

/** The per-cluster key a kubeconfig carries, as hex. Knowing it gives access to this cluster only. */
export function deriveClusterKey(nonce: string, clusterKey: string): string {
  return createHmac("sha256", Buffer.from(nonce, "utf8"))
    .update(`flaks-cluster-key-v1${clusterKey}`, "utf8")
    .digest("hex");
}

/** The proof of one side of the handshake: an HMAC under the per-cluster key `k` (hex). */
export function handshakeProof(
  k: string,
  role: "server" | "client",
  cc: string,
  sc: string,
  clusterKey: string,
): string {
  return createHmac("sha256", Buffer.from(k, "hex")).update(`${role}${cc}${sc}${clusterKey}`, "utf8").digest("hex");
}

/** Constant-time comparison of two proofs; anything that is not 64 hex never matches. */
export function proofMatches(expected: string, given: unknown): boolean {
  if (!isHex64(expected) || !isHex64(given)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given, "hex"));
}

/** Wraps a status in the ExecCredential object that kubectl and client-go read from stdout. */
export function execCredential(status: ExecCredentialStatus): object {
  return { apiVersion: "client.authentication.k8s.io/v1", kind: "ExecCredential", status };
}
