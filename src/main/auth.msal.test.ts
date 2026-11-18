import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARM_SCOPE, AuthService, AZURE_CLI_CLIENT_ID } from "./auth";
import { createMsalNetworkClient } from "./http";
import { SafeStorageCredentials, type SafeStorageLike } from "./safe-storage-credentials";
import { type CredentialsLike, SecretStore } from "./secret-store";

import type { Fetch } from "./arm-client";

/**
 * The real MSAL (`PublicClientApplication`) behind AuthService, with the extension's network client and stores. Only
 * Entra ID is fake: a fetch that answers like it. The browser is simulated by a GET to MSAL's loopback listener.
 */

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const OID = "00000000-1111-2222-3333-444444444444";
const USERNAME = "user@contoso.example";
const HOME_ACCOUNT_ID = `${OID}.${TENANT}`;

const b64url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

function idToken(nonce: string | undefined, nowSec: number): string {
  const header = { typ: "JWT", alg: "RS256", kid: "test-key" };
  const claims = {
    aud: AZURE_CLI_CLIENT_ID,
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 3600,
    name: "Test User",
    oid: OID,
    preferred_username: USERNAME,
    rh: "0.AAAA",
    sub: "subject-value",
    tid: TENANT,
    uti: "uti-value",
    ver: "2.0",
    ...(nonce === undefined ? {} : { nonce }),
  };
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}.c2lnbmF0dXJl`;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "x-ms-request-id": randomUUID() },
  });

function openIdConfiguration(tenant: string) {
  const base = `https://login.microsoftonline.com/${tenant}`;
  return {
    token_endpoint: `${base}/oauth2/v2.0/token`,
    token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
    jwks_uri: `${base}/discovery/v2.0/keys`,
    response_modes_supported: ["query", "fragment", "form_post"],
    subject_types_supported: ["pairwise"],
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code", "id_token", "code id_token", "id_token token"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    issuer: tenant === "organizations" ? "https://login.microsoftonline.com/{tenantid}/v2.0" : `${base}/v2.0`,
    request_uri_parameter_supported: false,
    userinfo_endpoint: "https://graph.microsoft.com/oidc/userinfo",
    authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
    device_authorization_endpoint: `${base}/oauth2/v2.0/devicecode`,
    http_logout_supported: true,
    frontchannel_logout_supported: true,
    end_session_endpoint: `${base}/oauth2/v2.0/logout`,
    claims_supported: ["sub", "iss", "aud", "exp", "iat", "nonce", "preferred_username", "name", "tid", "ver", "oid"],
    kerberos_endpoint: `${base}/kerberos`,
    tenant_region_scope: "EU",
    cloud_instance_name: "microsoftonline.com",
    cloud_graph_host_name: "graph.windows.net",
    msgraph_host: "graph.microsoft.com",
    rbac_url: "https://pas.windows.net",
  };
}

const instanceDiscovery = {
  tenant_discovery_endpoint: "https://login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration",
  "api-version": "1.1",
  metadata: [
    {
      preferred_network: "login.microsoftonline.com",
      preferred_cache: "login.windows.net",
      aliases: ["login.microsoftonline.com", "login.windows.net", "login.microsoft.com", "sts.windows.net"],
    },
  ],
};

interface FakeEntra {
  fetch: Fetch;
  /** The `nonce` of the last authorize URL, echoed in the id_token. */
  nonce?: string;
  tokenRequests: URLSearchParams[];
}

function fakeEntra(): FakeEntra {
  const entra: FakeEntra = {
    tokenRequests: [],
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== "login.microsoftonline.com") throw new Error(`unexpected host ${url.hostname}`);
      if (url.pathname === "/common/discovery/instance") return json(instanceDiscovery);
      const wellKnown = /^\/([^/]+)\/v2\.0\/\.well-known\/openid-configuration$/.exec(url.pathname);
      if (wellKnown) return json(openIdConfiguration(wellKnown[1]));
      if (/^\/[^/]+\/oauth2\/v2\.0\/token$/.test(url.pathname) && init?.method === "POST") {
        const form = new URLSearchParams(String(init.body));
        entra.tokenRequests.push(form);
        const nowSec = Math.floor(Date.now() / 1000);
        return json({
          token_type: "Bearer",
          scope: "https://management.azure.com/user_impersonation https://management.azure.com/.default",
          expires_in: 4799,
          ext_expires_in: 4799,
          access_token: `access-${entra.tokenRequests.length}`,
          refresh_token: `refresh-${entra.tokenRequests.length}`,
          id_token: idToken(entra.nonce, nowSec),
          client_info: b64url(JSON.stringify({ uid: OID, utid: TENANT })),
        });
      }
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url.pathname}`);
    },
  };
  return entra;
}

/** The browser: reads the authorize URL and calls the loopback redirect with a code and the state. */
function browser(entra: FakeEntra): (url: string) => Promise<void> {
  return async (authorizeUrl) => {
    const params = new URL(authorizeUrl).searchParams;
    entra.nonce = params.get("nonce") ?? undefined;
    const redirect = new URL(params.get("redirect_uri") ?? "");
    // Entra answers with response_mode=form_post: a POST of the form to the redirect URI.
    const form = new URLSearchParams({
      code: "auth-code",
      state: params.get("state") ?? "",
      client_info: b64url(JSON.stringify({ uid: OID, utid: TENANT })),
    }).toString();
    // Not awaited: MSAL waits for this request only after openBrowser returned.
    setTimeout(() => {
      const req = http.request(
        redirect,
        { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } },
        (res) => res.resume(),
      );
      req.on("error", () => undefined);
      req.end(form);
    }, 10);
  };
}

/** Reversible, like Electron's safeStorage: the plain text never lands on disk as is. */
const fakeSafeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, "utf8").toString("base64")}`, "utf8"),
  decryptString: (enc) => {
    const text = enc.toString("utf8");
    if (!text.startsWith("enc:")) throw new Error("bad ciphertext");
    return Buffer.from(text.slice(4), "base64").toString("utf8");
  },
};

function memoryCredentials(): CredentialsLike {
  const data = new Map<string, string>();
  return {
    isAvailable: async () => true,
    get: async (k) => data.get(k),
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
    keys: async () => [...data.keys()],
  };
}

describe("AuthService over the real MSAL", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "aks-msal-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const stores: Array<[string, () => CredentialsLike]> = [
    [
      "safeStorage file",
      () =>
        new SafeStorageCredentials({
          safeStorage: fakeSafeStorage,
          filePath: path.join(dir, "credentials.json"),
          platform: "darwin",
        }),
    ],
    [
      "host-style credentials",
      (() => {
        let shared: CredentialsLike | undefined;
        return () => {
          shared ??= memoryCredentials();
          return shared;
        };
      })(),
    ],
  ];

  it.each(stores)(
    "keeps a signed-in account over %s, across a restart",
    async (_name, credentials) => {
      const entra = fakeEntra();
      const order = { ids: [] as string[] };
      const service = (creds: CredentialsLike): AuthService =>
        new AuthService({
          clientId: AZURE_CLI_CLIENT_ID,
          secrets: new SecretStore(creds),
          openBrowser: browser(entra),
          getOrder: () => order.ids,
          setOrder: (ids) => {
            order.ids = ids;
          },
          networkClient: createMsalNetworkClient(entra.fetch),
        });

      const auth = service(credentials());
      const added = await auth.addAccount();
      expect(added).toEqual({ accountId: HOME_ACCOUNT_ID, username: USERNAME, homeTenantId: TENANT });
      expect(await auth.accounts()).toEqual([added]);

      const restarted = service(credentials());
      expect(await restarted.accounts()).toEqual([added]);
      const token = await restarted.getToken(ARM_SCOPE, added.accountId);
      expect(token.token).toMatch(/^access-/);
    },
    20_000,
  );
});
