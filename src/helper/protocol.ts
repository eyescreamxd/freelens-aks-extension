// Wire protocol between the exec helper and the extension's HelperServer. It is bundled into the plain-Node helper,
// so it must not import `@freelensapp/extensions`, React, mobx or Electron.

export interface HelperRequest {
  nonce: string;
  clusterKey: string;
}

export interface ExecCredentialStatus {
  token?: string;
  clientCertificateData?: string;
  clientKeyData?: string;
  expirationTimestamp?: string;
}

export type HelperResponse = { ok: true; status: ExecCredentialStatus } | { ok: false; error: string };

/** Largest request line the server accepts, in bytes. */
export const MAX_REQUEST_BYTES = 4096;

/** Wraps a status in the ExecCredential object that kubectl and client-go read from stdout. */
export function execCredential(status: ExecCredentialStatus): object {
  return { apiVersion: "client.authentication.k8s.io/v1", kind: "ExecCredential", status };
}
