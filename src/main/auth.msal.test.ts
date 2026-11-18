import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
/** A tenant the first user is a guest in. */
const GUEST_TENANT = "9b6e1f5c-0d2a-4e8b-a1c3-5f7d9e0b2c4a";

interface User {
  oid: string;
  username: string;
  /** The home tenant. */
  tenant: string;
}

const USER: User = { oid: OID, username: USERNAME, tenant: TENANT };
const OTHER_USER: User = {
  oid: "55555555-6666-7777-8888-999999999999",
  username: "admin@fabrikam.example",
  tenant: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9",
};

const b64url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

function idToken(nonce: string | undefined, nowSec: number, user: User = USER, tenant = user.tenant): string {
  const header = { typ: "JWT", alg: "RS256", kid: "test-key" };
  const claims = {
    aud: AZURE_CLI_CLIENT_ID,
    iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 3600,
    name: "Test User",
    oid: user.oid,
    preferred_username: user.username,
    rh: "0.AAAA",
    sub: "subject-value",
    tid: tenant,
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
  /** Who signs in in the browser; a refresh is answered for the user its token was issued to. */
  user: User;
}

/** A refresh token names its user, so a refresh is answered for that user, as Entra does. */
const refreshUsers = new Map<string, User>();

function fakeEntra(): FakeEntra {
  const entra: FakeEntra = {
    tokenRequests: [],
    user: USER,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== "login.microsoftonline.com") throw new Error(`unexpected host ${url.hostname}`);
      if (url.pathname === "/common/discovery/instance") return json(instanceDiscovery);
      const wellKnown = /^\/([^/]+)\/v2\.0\/\.well-known\/openid-configuration$/.exec(url.pathname);
      if (wellKnown) return json(openIdConfiguration(wellKnown[1]));
      const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname);
      if (token && init?.method === "POST") {
        const form = new URLSearchParams(String(init.body));
        entra.tokenRequests.push(form);
        const refreshed = form.get("refresh_token");
        const user = (refreshed && refreshUsers.get(refreshed)) || entra.user;
        // The tokens of a tenant name it in `tid`, which MSAL caches the tenant profile under.
        const tenant = token[1] === "organizations" || token[1] === "common" ? user.tenant : token[1];
        const nowSec = Math.floor(Date.now() / 1000);
        const refresh = `refresh-${randomUUID()}`;
        refreshUsers.set(refresh, user);
        return json({
          token_type: "Bearer",
          scope: "https://management.azure.com/user_impersonation https://management.azure.com/.default",
          expires_in: 4799,
          ext_expires_in: 4799,
          access_token: `access-${entra.tokenRequests.length}`,
          refresh_token: refresh,
          id_token: idToken(entra.nonce, nowSec, user, tenant),
          client_info: b64url(JSON.stringify({ uid: user.oid, utid: user.tenant })),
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
      client_info: b64url(JSON.stringify({ uid: entra.user.oid, utid: entra.user.tenant })),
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

/** Credentials in memory; a `set` waits for `latch.held` while it is set. */
function memoryCredentials(latch: { held?: Promise<void> } = {}): CredentialsLike {
  const data = new Map<string, string>();
  return {
    isAvailable: async () => true,
    get: async (k) => data.get(k),
    set: async (k, v) => {
      await latch.held;
      data.set(k, v);
    },
    delete: async (k) => void data.delete(k),
    keys: async () => [...data.keys()],
  };
}

/** A service over memory credentials, with a restart and a view of what is stored. */
function setup(creds: CredentialsLike = memoryCredentials()) {
  const entra = fakeEntra();
  const order = { ids: [] as string[] };
  /** A new service over the same stores: what a restart of Freelens starts with. */
  const start = (): AuthService =>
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
  const auth = start();
  /** What the stored cache still holds of a user: account entities and tokens, by the user's object ID. */
  const stored = async (user: User): Promise<string[]> => {
    const raw = await new SecretStore(creds).readMsalCache();
    if (raw === undefined) return [];
    const cache = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    return Object.entries(cache).flatMap(([kind, entries]) =>
      Object.keys(entries ?? {})
        .filter((key) => key.includes(user.oid))
        .map((key) => `${kind}:${key}`),
    );
  };
  return { entra, auth, creds, stored, start, order };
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

  describe("sign-out", () => {
    it("removes every tenant profile and token of the account", async () => {
      const { auth, creds, stored } = setup();
      const added = await auth.addAccount();
      // Discovery reads a second tenant, which caches a second tenant profile of the same account.
      await auth.getToken(ARM_SCOPE, added.accountId, GUEST_TENANT);
      expect((await stored(USER)).length).toBeGreaterThan(0);

      await expect(auth.signOut(added.accountId)).resolves.toEqual({ last: true });

      expect(await auth.accounts()).toEqual([]);
      await expect(auth.getToken(ARM_SCOPE, added.accountId, GUEST_TENANT)).rejects.toThrow("Sign in to Azure again");
      // No tenant profile is left for a tenant sign-in to start from.
      await expect(auth.signInTenant(added.accountId, GUEST_TENANT)).rejects.toThrow("Sign in to Azure again");
      expect(await stored(USER)).toEqual([]);
      expect(await creds.keys()).toEqual([]);
    }, 20_000);

    it("gets a token for another tenant right after the sign-in, before any restart", async () => {
      const { auth } = setup();
      const added = await auth.addAccount();
      await expect(auth.getToken(ARM_SCOPE, added.accountId, GUEST_TENANT)).resolves.toMatchObject({
        token: expect.stringMatching(/^access-/),
      });
    }, 20_000);

    it("does not bring a signed-out account back on the next token request, after a restart", async () => {
      const { entra, auth: first, stored, start } = setup();
      const a = await first.addAccount();
      entra.user = OTHER_USER;
      const b = await first.addAccount();

      const auth = start();
      expect(await auth.accounts()).toEqual([a, b]);
      await auth.signOut(a.accountId);
      // A refresh asks for tokens of the account that is left.
      await auth.getToken(ARM_SCOPE, b.accountId, GUEST_TENANT);

      expect(await auth.accounts()).toEqual([b]);
      expect(await stored(USER)).toEqual([]);
      expect(await start().accounts()).toEqual([b]);
    }, 20_000);

    it("leaves the other account as it was", async () => {
      const { entra, auth, stored } = setup();
      const first = await auth.addAccount();
      await auth.getToken(ARM_SCOPE, first.accountId, GUEST_TENANT);
      entra.user = OTHER_USER;
      const second = await auth.addAccount();
      await auth.getToken(ARM_SCOPE, second.accountId, GUEST_TENANT);
      const secondStored = await stored(OTHER_USER);

      await expect(auth.signOut(first.accountId)).resolves.toEqual({ last: false });

      expect(await auth.accounts()).toEqual([second]);
      expect(await stored(USER)).toEqual([]);
      expect(await stored(OTHER_USER)).toEqual(secondStored);

      await expect(auth.signOut(second.accountId)).resolves.toEqual({ last: true });
      expect(await auth.accounts()).toEqual([]);
      expect(await stored(OTHER_USER)).toEqual([]);
    }, 20_000);
  });

  describe("cache consistency", () => {
    it.each([
      ["broken JSON", '{"a":broken'],
      ["a secret in broken JSON", '{"RefreshToken":{"k":{"secret":refresh-LEAKME}}}'],
      ["null", "null"],
    ])(
      "treats a stored cache of %s as empty, says nothing of it, and replaces it",
      async (_name, blob) => {
        const creds = memoryCredentials();
        await new SecretStore(creds).writeMsalCache(blob);
        const { auth, start } = setup(creds);
        const failures: unknown[] = [];
        const attempt = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
          try {
            return await run();
          } catch (error) {
            failures.push(error);
            return undefined;
          }
        };

        expect(await attempt(() => auth.accounts())).toEqual([]);
        const added = await attempt(() => auth.addAccount());
        expect(added?.accountId).toBe(HOME_ACCOUNT_ID);
        expect(await attempt(() => auth.getToken(ARM_SCOPE, HOME_ACCOUNT_ID))).toMatchObject({
          token: expect.any(String),
        });
        expect(await attempt(() => start().accounts())).toEqual([added]);
        const raw = await new SecretStore(creds).readMsalCache();
        expect(() => JSON.parse(raw ?? "")).not.toThrow();
        expect(failures.map(String)).toEqual([]);
      },
      20_000,
    );

    it("does not bring back an account whose sign-out is still being written when a token request refreshes it", async () => {
      const latch: { held?: Promise<void> } = {};
      const { entra, auth, stored, start } = setup(memoryCredentials(latch));
      const a = await auth.addAccount();
      entra.user = OTHER_USER;
      const b = await auth.addAccount();

      let release: () => void = () => undefined;
      latch.held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signingOut = auth.signOut(a.accountId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const requests = entra.tokenRequests.length;
      const token = auth.getToken(ARM_SCOPE, a.accountId, GUEST_TENANT).then(
        () => "token",
        (error: Error) => error.name,
      );
      await vi
        .waitFor(() => expect(entra.tokenRequests.length).toBeGreaterThan(requests), { timeout: 300 })
        .catch(() => undefined);
      latch.held = undefined;
      release();

      expect(await token).toBe("NeedsSignInError");
      await expect(signingOut).resolves.toEqual({ last: false });
      expect(await auth.accounts()).toEqual([b]);
      expect(await stored(USER)).toEqual([]);
      expect(await start().accounts()).toEqual([b]);
    }, 20_000);
  });
});
