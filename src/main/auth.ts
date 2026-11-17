import {
  type Configuration,
  type ICachePlugin,
  InteractionRequiredAuthError,
  type AccountInfo as MsalAccount,
  PublicClientApplication,
  type TokenCacheContext,
} from "@azure/msal-node";

import type { SecretStore } from "./secret-store";

export const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
export const ARM_SCOPE = "https://management.azure.com/.default";
export const AKS_SCOPE = "6dae42f8-4368-4678-94ff-3960e28e3630/.default";

const AUTHORITY_BASE = "https://login.microsoftonline.com";
const DEFAULT_TTL_MS = 5 * 60_000;
const INTERACTION_CODES = new Set(["interaction_required", "consent_required", "login_required", "invalid_grant"]);

const SUCCESS_TEMPLATE = "<html><body>Signed in. You can close this window.</body></html>";
const ERROR_TEMPLATE = "<html><body>Sign-in failed. You can close this window and try again.</body></html>";

/** Thrown when a token cannot be obtained silently. Carries no user data. */
export class NeedsSignInError extends Error {
  accountId?: string;
  tenantId?: string;

  constructor(info: { accountId?: string; tenantId?: string } = {}) {
    super("Sign in to Azure again");
    this.name = "NeedsSignInError";
    this.accountId = info.accountId;
    this.tenantId = info.tenantId;
  }
}

export interface AccessToken {
  token: string;
  expiresOn: Date;
}

export interface AccountInfo {
  /** MSAL homeAccountId. */
  accountId: string;
  username: string;
  homeTenantId: string;
}

export interface AuthServiceDeps {
  clientId: string;
  secrets: SecretStore;
  openBrowser: (url: string) => Promise<void>;
  getOrder: () => string[];
  setOrder: (ids: string[]) => void;
  createApp?: (cfg: Configuration) => PublicClientApplication;
  now?: () => Date;
}

function needsInteraction(error: unknown): boolean {
  if (error instanceof InteractionRequiredAuthError) return true;
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  return typeof code === "string" && INTERACTION_CODES.has(code);
}

function toAccountInfo(a: MsalAccount): AccountInfo {
  const dot = a.homeAccountId.indexOf(".");
  return {
    accountId: a.homeAccountId,
    username: a.username,
    homeTenantId: dot >= 0 ? a.homeAccountId.slice(dot + 1) : a.tenantId,
  };
}

export class AuthService {
  private app?: PublicClientApplication;
  private loaded?: Promise<string | undefined>;
  private readonly now: () => Date;

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Reads the persisted cache only on the first access; later accesses keep MSAL's in-memory cache. */
  private readonly cachePlugin: ICachePlugin = {
    beforeCacheAccess: async (ctx: TokenCacheContext) => {
      if (this.loaded) {
        await this.loaded;
        return;
      }
      // An unreadable cache counts as empty.
      this.loaded = this.deps.secrets.readMsalCache().catch(() => undefined);
      const serialized = await this.loaded;
      if (serialized !== undefined) ctx.tokenCache.deserialize(serialized);
    },
    afterCacheAccess: async (ctx: TokenCacheContext) => {
      if (ctx.cacheHasChanged) await this.deps.secrets.writeMsalCache(ctx.tokenCache.serialize());
    },
  };

  private getApp(): PublicClientApplication {
    if (this.app) return this.app;
    const cfg: Configuration = {
      auth: { clientId: this.deps.clientId, authority: `${AUTHORITY_BASE}/organizations` },
      cache: { cachePlugin: this.cachePlugin },
    };
    this.app = this.deps.createApp ? this.deps.createApp(cfg) : new PublicClientApplication(cfg);
    return this.app;
  }

  private async requireStorage(): Promise<void> {
    if (!(await this.deps.secrets.isAvailable())) throw new Error("Secure storage is unavailable");
  }

  private async cacheAccounts(): Promise<MsalAccount[]> {
    const all = await this.getApp().getTokenCache().getAllAccounts();
    const seen = new Set<string>();
    return all.filter((a) => !seen.has(a.homeAccountId) && seen.add(a.homeAccountId));
  }

  async addAccount(): Promise<AccountInfo> {
    await this.requireStorage();
    const result = await this.getApp().acquireTokenInteractive({
      scopes: [ARM_SCOPE],
      openBrowser: this.deps.openBrowser,
      successTemplate: SUCCESS_TEMPLATE,
      errorTemplate: ERROR_TEMPLATE,
      prompt: "select_account",
    });
    if (!result.account) throw new Error("Sign-in did not return an account");
    const info = toAccountInfo(result.account);
    const order = this.deps.getOrder();
    if (!order.includes(info.accountId)) this.deps.setOrder([...order, info.accountId]);
    return info;
  }

  async signInTenant(accountId: string, tenantId: string): Promise<void> {
    await this.requireStorage();
    const account = await this.getApp().getTokenCache().getAccountByHomeId(accountId);
    if (!account) throw new NeedsSignInError({ accountId, tenantId });
    await this.getApp().acquireTokenInteractive({
      scopes: [ARM_SCOPE],
      authority: `${AUTHORITY_BASE}/${tenantId}`,
      loginHint: account.username,
      openBrowser: this.deps.openBrowser,
      successTemplate: SUCCESS_TEMPLATE,
      errorTemplate: ERROR_TEMPLATE,
    });
  }

  async accounts(): Promise<AccountInfo[]> {
    if (!(await this.deps.secrets.isAvailable())) return [];
    const list = (await this.cacheAccounts()).map(toAccountInfo);
    const order = this.deps.getOrder();
    const rank = (id: string): number => {
      const i = order.indexOf(id);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    // Array.prototype.sort is stable, so unordered accounts keep cache order.
    return list.sort((a, b) => rank(a.accountId) - rank(b.accountId));
  }

  async getToken(scope: string, accountId: string, tenantId?: string): Promise<AccessToken> {
    const failure = new NeedsSignInError({ accountId, tenantId });
    if (!(await this.deps.secrets.isAvailable())) throw failure;
    const account = await this.getApp().getTokenCache().getAccountByHomeId(accountId);
    if (!account) throw failure;
    try {
      const result = await this.getApp().acquireTokenSilent({
        account,
        scopes: [scope],
        authority: `${AUTHORITY_BASE}/${tenantId ?? "organizations"}`,
      });
      return {
        token: result.accessToken,
        expiresOn: result.expiresOn ?? new Date(this.now().getTime() + DEFAULT_TTL_MS),
      };
    } catch (error) {
      if (needsInteraction(error)) throw failure;
      throw error;
    }
  }

  async signOut(accountId: string): Promise<{ last: boolean }> {
    const cache = this.getApp().getTokenCache();
    const account = await cache.getAccountByHomeId(accountId);
    if (account) await cache.removeAccount(account);
    this.deps.setOrder(this.deps.getOrder().filter((id) => id !== accountId));
    const last = (await this.cacheAccounts()).length === 0;
    if (last) await this.deps.secrets.clearAll();
    return { last };
  }
}
