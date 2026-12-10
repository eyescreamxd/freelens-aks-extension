import { InteractionRequiredAuthError } from "@azure/msal-node";
import { describe, expect, it, vi } from "vitest";
import { AKS_SCOPE, ARM_SCOPE, AuthService, NeedsSignInError } from "./auth";
import { type CredentialsLike, SecretStore } from "./secret-store";

import type { ICachePlugin, INetworkModule, AccountInfo as MsalAccount, TokenCacheContext } from "@azure/msal-node";

function msalAccount(id: string, username = `${id}@example.test`): MsalAccount {
  return {
    homeAccountId: id,
    environment: "login.microsoftonline.com",
    tenantId: `home-${id}`,
    username,
    localAccountId: `local-${id}`,
  };
}

function makeCreds(opts: { available?: boolean } = {}) {
  const data = new Map<string, string>();
  let inFlight = 0;
  let overlapped = false;
  const guard = async <T>(fn: () => T): Promise<T> => {
    inFlight++;
    if (inFlight > 1) overlapped = true;
    await new Promise((r) => setTimeout(r, 1));
    const out = fn();
    inFlight--;
    return out;
  };
  const creds: CredentialsLike = {
    isAvailable: async () => opts.available ?? true,
    get: (k) => guard(() => data.get(k)),
    set: (k, v) => guard(() => void data.set(k, v)),
    delete: (k) => guard(() => void data.delete(k)),
    keys: async () => [...data.keys()],
  };
  return { creds, data, wasOverlapped: () => overlapped };
}

interface FakeOptions {
  silent?: (req: Record<string, unknown>) => Promise<{ accessToken: string; expiresOn: Date | null }>;
  nextAccounts?: MsalAccount[];
}

function setup(
  opts: { available?: boolean; order?: string[]; fake?: FakeOptions; networkClient?: INetworkModule } = {},
) {
  const { creds, data, wasOverlapped } = makeCreds({ available: opts.available });
  const secrets = new SecretStore(creds);
  const readSpy = vi.spyOn(secrets, "readMsalCache");
  const clearSpy = vi.spyOn(secrets, "clearAll");
  const order = { ids: opts.order ?? [] };
  const state = { accounts: [] as MsalAccount[] };
  const nextAccounts = [...(opts.fake?.nextAccounts ?? [])];
  const interactive = vi.fn();
  const silent = vi.fn(
    opts.fake?.silent ?? (async () => ({ accessToken: "tok", expiresOn: new Date("2030-01-01T00:00:00Z") })),
  );
  const removeAccount = vi.fn();
  let plugin: ICachePlugin | undefined;
  let cfg: { auth: { clientId: string; authority?: string }; system?: { networkClient?: INetworkModule } } | undefined;

  // Runs `fn` inside before/after cache hooks, like MSAL does around every operation.
  const withCache = async <T>(fn: () => Promise<T> | T, changes: boolean): Promise<T> => {
    const ctx = {
      cacheHasChanged: false,
      tokenCache: {
        serialize: () => JSON.stringify(state.accounts),
        deserialize: (s: string) => {
          // As MSAL: an empty snapshot is not parsed.
          if (s !== "") state.accounts = JSON.parse(s) as MsalAccount[];
        },
      },
    } as unknown as TokenCacheContext;
    await plugin?.beforeCacheAccess(ctx);
    const out = await fn();
    (ctx as { cacheHasChanged: boolean }).cacheHasChanged = changes;
    await plugin?.afterCacheAccess(ctx);
    return out;
  };

  const createApp = ((c: typeof cfg) => {
    cfg = c;
    plugin = (c as { cache?: { cachePlugin?: ICachePlugin } }).cache?.cachePlugin;
    return {
      acquireTokenInteractive: async (req: Record<string, unknown>) => {
        interactive(req);
        const acc = nextAccounts.shift();
        return withCache(() => {
          if (acc && !state.accounts.some((a) => a.homeAccountId === acc.homeAccountId)) state.accounts.push(acc);
          return { account: acc ?? null, accessToken: "x", expiresOn: new Date() };
        }, true);
      },
      acquireTokenSilent: (req: Record<string, unknown>) => withCache(() => silent(req), true),
      getTokenCache: () => ({
        getAllAccounts: () => withCache(() => [...state.accounts], false),
        getAccountByHomeId: (id: string) =>
          withCache(() => state.accounts.find((a) => a.homeAccountId === id) ?? null, false),
        removeAccount: (a: MsalAccount) =>
          withCache(() => {
            removeAccount(a);
            state.accounts = state.accounts.filter((x) => x.homeAccountId !== a.homeAccountId);
          }, true),
      }),
    };
  }) as never;

  const openBrowser = vi.fn(async () => undefined);
  const now = new Date("2026-01-01T00:00:00Z");
  const auth = new AuthService({
    clientId: "client-1",
    secrets,
    openBrowser,
    getOrder: () => order.ids,
    setOrder: (ids) => {
      order.ids = ids;
    },
    createApp,
    now: () => now,
    networkClient: opts.networkClient,
  });
  return {
    auth,
    secrets,
    data,
    order,
    interactive,
    silent,
    removeAccount,
    readSpy,
    clearSpy,
    wasOverlapped,
    now,
    getCfg: () => cfg,
    openBrowser,
  };
}

describe("AuthService", () => {
  it("gives MSAL the injected network client, so its HTTP goes through the host", async () => {
    const networkClient: INetworkModule = {
      sendGetRequestAsync: vi.fn(),
      sendPostRequestAsync: vi.fn(),
    };
    const t = setup({ networkClient });
    await t.auth.accounts();
    expect(t.getCfg()?.system?.networkClient).toBe(networkClient);
  });

  it("configures the app with client id, organizations authority and a cache plugin", async () => {
    const t = setup();
    await t.auth.accounts();
    expect(t.getCfg()?.auth.clientId).toBe("client-1");
    expect(t.getCfg()?.auth.authority).toBe("https://login.microsoftonline.com/organizations");
  });

  it("cache plugin writes serialize() when the cache changed and deserializes the stored value", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    const write = vi.spyOn(t.secrets, "writeMsalCache");
    const list = await t.auth.accounts();
    expect(list.map((a) => a.accountId)).toEqual(["acc1"]);
    await t.auth.getToken(AKS_SCOPE, "acc1", "t1");
    expect(write).toHaveBeenCalledWith(JSON.stringify([msalAccount("acc1")]));
  });

  it("getToken uses the tenant authority and returns expiresOn", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    const res = await t.auth.getToken(AKS_SCOPE, "acc1", "t1");
    expect(t.silent).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ homeAccountId: "acc1" }),
        scopes: [AKS_SCOPE],
        authority: "https://login.microsoftonline.com/t1",
      }),
    );
    expect(res).toEqual({ token: "tok", expiresOn: new Date("2030-01-01T00:00:00Z") });
  });

  it("selects the tenant profile explicitly for multi-tenant accounts", async () => {
    const t = setup();
    const guestB = { ...msalAccount("uid.A"), tenantId: "B" };
    const homeA = { ...msalAccount("uid.A"), tenantId: "A" };
    await t.secrets.writeMsalCache(JSON.stringify([guestB, homeA]));
    const tenantOf = (call: number) => {
      const req = t.silent.mock.calls[call][0] as { account: MsalAccount; authority: string };
      return [req.account.tenantId, req.authority];
    };
    await t.auth.getToken(ARM_SCOPE, "uid.A", "B");
    await t.auth.getToken(ARM_SCOPE, "uid.A", "A");
    await t.auth.getToken(ARM_SCOPE, "uid.A", "C");
    await t.auth.getToken(ARM_SCOPE, "uid.A");
    expect(tenantOf(0)).toEqual(["B", "https://login.microsoftonline.com/B"]);
    expect(tenantOf(1)).toEqual(["A", "https://login.microsoftonline.com/A"]);
    expect(tenantOf(2)).toEqual(["C", "https://login.microsoftonline.com/C"]);
    expect(tenantOf(3)).toEqual(["A", "https://login.microsoftonline.com/organizations"]);
  });

  it("treats a corrupt cache as empty without leaking its content", async () => {
    const t = setup();
    await t.secrets.writeMsalCache('{"a":tRT-SECRET-abc}');
    const err = await t.auth.getToken(AKS_SCOPE, "acc1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeedsSignInError);
    expect(String((err as Error).message)).not.toContain("SECRET");
  });

  it("uses the organizations authority without a tenant", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    await t.auth.getToken(ARM_SCOPE, "acc1");
    expect(t.silent).toHaveBeenCalledWith(
      expect.objectContaining({ authority: "https://login.microsoftonline.com/organizations" }),
    );
  });

  it("maps expiresOn null to now + 5 minutes", async () => {
    const t = setup({ fake: { silent: async () => ({ accessToken: "tok", expiresOn: null }) } });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    const res = await t.auth.getToken(AKS_SCOPE, "acc1");
    expect(res.expiresOn).toEqual(new Date(t.now.getTime() + 5 * 60_000));
  });

  it("reads the cache once and writes sequentially across parallel getToken calls", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    t.readSpy.mockClear();
    await Promise.all([1, 2, 3, 4].map((i) => t.auth.getToken(AKS_SCOPE, "acc1", `t${i}`)));
    expect(t.readSpy).toHaveBeenCalledTimes(1);
    expect(t.wasOverlapped()).toBe(false);
  });

  it.each(["interaction_required", "consent_required", "login_required", "invalid_grant"])(
    "maps %s to NeedsSignInError",
    async (code) => {
      const t = setup({
        fake: {
          silent: async () => {
            throw Object.assign(new Error("x"), { errorCode: code });
          },
        },
      });
      await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
      await expect(t.auth.getToken(AKS_SCOPE, "acc1", "t1")).rejects.toMatchObject({
        name: "NeedsSignInError",
        accountId: "acc1",
        tenantId: "t1",
        message: "Sign in to Azure again",
      });
    },
  );

  it("maps InteractionRequiredAuthError instances", async () => {
    const t = setup({
      fake: {
        silent: async () => {
          throw new InteractionRequiredAuthError("some_other_code", "corr");
        },
      },
    });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    const err = await t.auth.getToken(AKS_SCOPE, "acc1", "t1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeedsSignInError);
  });

  it("propagates other errors", async () => {
    const t = setup({
      fake: {
        silent: async () => {
          throw new Error("network down");
        },
      },
    });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    await expect(t.auth.getToken(AKS_SCOPE, "acc1")).rejects.toThrow("network down");
  });

  it("throws NeedsSignInError for an unknown account", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    const err = await t.auth.getToken(AKS_SCOPE, "acc9").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeedsSignInError);
    expect((err as NeedsSignInError).accountId).toBe("acc9");
  });

  it("addAccount twice keeps sign-in order and uses select_account", async () => {
    const t = setup({ fake: { nextAccounts: [msalAccount("acc2"), msalAccount("acc1")] } });
    await t.auth.addAccount();
    await t.auth.addAccount();
    expect(t.interactive).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "select_account", scopes: [ARM_SCOPE], openBrowser: t.openBrowser }),
    );
    expect(t.order.ids).toEqual(["acc2", "acc1"]);
    expect((await t.auth.accounts()).map((a) => a.accountId)).toEqual(["acc2", "acc1"]);
  });

  it("addAccount for an existing account does not duplicate the order", async () => {
    const t = setup({ fake: { nextAccounts: [msalAccount("acc1"), msalAccount("acc1")] } });
    await t.auth.addAccount();
    await t.auth.addAccount();
    expect(t.order.ids).toEqual(["acc1"]);
  });

  it("puts accounts missing from the order last", async () => {
    const t = setup({ order: ["b"] });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("a"), msalAccount("b"), msalAccount("c")]));
    expect((await t.auth.accounts()).map((a) => a.accountId)).toEqual(["b", "a", "c"]);
  });

  it("signInTenant uses the tenant authority and the username as loginHint", async () => {
    const t = setup();
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1", "user@example.test")]));
    await t.auth.signInTenant("acc1", "t7");
    expect(t.interactive).toHaveBeenCalledWith(
      expect.objectContaining({
        scopes: [ARM_SCOPE],
        authority: "https://login.microsoftonline.com/t7",
        loginHint: "user@example.test",
      }),
    );
  });

  it("signOut removes accounts and clears secrets only for the last one", async () => {
    const t = setup({ order: ["acc1", "acc2"] });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1"), msalAccount("acc2")]));
    expect(await t.auth.signOut("acc1")).toEqual({ last: false });
    expect(t.removeAccount).toHaveBeenCalledWith(expect.objectContaining({ homeAccountId: "acc1" }));
    expect(t.clearSpy).not.toHaveBeenCalled();
    expect(t.order.ids).toEqual(["acc2"]);
    await expect(t.auth.getToken(AKS_SCOPE, "acc2")).resolves.toMatchObject({ token: "tok" });
    expect(await t.auth.signOut("acc2")).toEqual({ last: true });
    expect(t.clearSpy).toHaveBeenCalledTimes(1);
    expect(t.order.ids).toEqual([]);
  });

  it("refuses to sign in when secure storage is unavailable", async () => {
    const t = setup({ available: false, fake: { nextAccounts: [msalAccount("acc1")] } });
    await expect(t.auth.addAccount()).rejects.toThrow("Secure storage is unavailable");
    expect(t.interactive).not.toHaveBeenCalled();
  });

  it("signInTenant asks for a new sign-in when the account is not in the cache", async () => {
    const t = setup();
    const err = await t.auth.signInTenant("acc9", "t7").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeedsSignInError);
    expect(err).toMatchObject({ accountId: "acc9", tenantId: "t7" });
    expect(t.interactive).not.toHaveBeenCalled();
  });

  it("without secure storage lists no accounts, refuses tokens and tenant sign-in", async () => {
    const t = setup({ available: false });
    expect(await t.auth.accounts()).toEqual([]);
    await expect(t.auth.getToken(AKS_SCOPE, "acc1")).rejects.toBeInstanceOf(NeedsSignInError);
    await expect(t.auth.signInTenant("acc1", "t7")).rejects.toThrow("Secure storage is unavailable");
    expect(t.interactive).not.toHaveBeenCalled();
    expect(t.silent).not.toHaveBeenCalled();
  });

  it("lists an account with several tenant profiles once", async () => {
    const t = setup();
    const home = msalAccount("acc1");
    await t.secrets.writeMsalCache(JSON.stringify([home, { ...home, tenantId: "t2" }, msalAccount("acc2")]));
    expect((await t.auth.accounts()).map((a) => a.accountId)).toEqual(["acc1", "acc2"]);
  });

  it("leaves no stored key behind after the last sign-out", async () => {
    const t = setup({ order: ["acc1"] });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    await t.auth.getToken(AKS_SCOPE, "acc1");
    await t.secrets.loadNonce();
    expect(await t.auth.signOut("acc1")).toEqual({ last: true });
    await t.secrets.drain();
    expect([...t.data.keys()]).toEqual([]);
  });

  it("signInTenant orders an account the user picked instead of the hinted one", async () => {
    const t = setup({ order: ["acc1"], fake: { nextAccounts: [msalAccount("acc2")] } });
    await t.secrets.writeMsalCache(JSON.stringify([msalAccount("acc1")]));
    await t.auth.signInTenant("acc1", "t7");
    expect(t.order.ids).toEqual(["acc1", "acc2"]);
  });

  describe("a cache read that failed", () => {
    const ids = async (t: ReturnType<typeof setup>): Promise<string[]> =>
      (JSON.parse((await t.secrets.readMsalCache()) ?? "[]") as Array<{ homeAccountId: string }>).map(
        (a) => a.homeAccountId,
      );

    it("is retried before Add account, so the intact accounts survive the write", async () => {
      const t = setup({ fake: { nextAccounts: [msalAccount("C")] } });
      await t.secrets.writeMsalCache(JSON.stringify([msalAccount("A"), msalAccount("B")]));
      t.readSpy.mockRejectedValueOnce(new Error("keychain denied"));
      expect(await t.auth.accounts()).toEqual([]);
      await t.auth.addAccount();
      expect(await ids(t)).toEqual(["A", "B", "C"]);
    });

    it("counts as empty when the retry fails too", async () => {
      const t = setup({ fake: { nextAccounts: [msalAccount("C")] } });
      await t.secrets.writeMsalCache(JSON.stringify([msalAccount("A"), msalAccount("B")]));
      t.readSpy.mockRejectedValueOnce(new Error("keychain denied")).mockRejectedValueOnce(new Error("still denied"));
      expect(await t.auth.accounts()).toEqual([]);
      await t.auth.addAccount();
      expect(await ids(t)).toEqual(["C"]);
    });

    it("is not repeated after a read that succeeded", async () => {
      const t = setup({ fake: { nextAccounts: [msalAccount("C")] } });
      await t.secrets.writeMsalCache(JSON.stringify([msalAccount("A")]));
      await t.auth.accounts();
      await t.auth.addAccount();
      expect(t.readSpy).toHaveBeenCalledTimes(1);
    });

    it("is retried before a tenant sign-in too", async () => {
      const t = setup({ fake: { nextAccounts: [msalAccount("A")] } });
      await t.secrets.writeMsalCache(JSON.stringify([msalAccount("A"), msalAccount("B")]));
      t.readSpy.mockRejectedValueOnce(new Error("keychain denied"));
      expect(await t.auth.accounts()).toEqual([]);
      await t.auth.signInTenant("A", "t7");
      expect(await ids(t)).toEqual(["A", "B"]);
    });
  });
});
