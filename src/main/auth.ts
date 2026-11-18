import {
  type Configuration,
  type ICachePlugin,
  type INetworkModule,
  InteractionRequiredAuthError,
  type AccountInfo as MsalAccount,
  PublicClientApplication,
  type TokenCacheContext,
} from "@azure/msal-node";
import { AZURE_CLI_CLIENT_ID } from "../common/model";

import type { SecretStore } from "./secret-store";

export { AZURE_CLI_CLIENT_ID };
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
  /** MSAL's HTTP to Entra ID; the host's client (C12), so proxy and CA settings apply. MSAL's own when absent. */
  networkClient?: INetworkModule;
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
  /** What the persisted cache holds: read from storage once, then whatever was last written to it. */
  private loaded?: Promise<string | undefined>;
  /** The last read of the persisted cache failed: memory is empty, the stored accounts may well be intact. */
  private readFailed = false;
  private readonly now: () => Date;

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Hands MSAL the persisted cache before every access, as it requires: `acquireTokenSilent` clears its in-memory
   * cache and rebuilds it from the snapshot the last `deserialize` gave it, and `serialize` merges memory into that
   * snapshot. A snapshot kept from the first access would bring back every account and token removed since. Storage
   * is read only on the first access (a keychain prompt is not repeated per token); after that, the snapshot is what
   * was last serialized, taken before its write resolves, so an access while the write is pending already sees it.
   * No lock: MSAL does not release one on every path, and between `serialize` and the snapshot there is no await.
   */
  private readonly cachePlugin: ICachePlugin = {
    beforeCacheAccess: async (ctx: TokenCacheContext) => {
      // An unreadable cache counts as empty.
      this.loaded ??= this.deps.secrets.readMsalCache().catch(() => {
        this.readFailed = true;
        return undefined;
      });
      const serialized = await this.loaded;
      if (serialized === undefined) return;
      try {
        ctx.tokenCache.deserialize(serialized);
      } catch {
        // A corrupt cache counts as empty and is replaced by the next write. MSAL keeps the string it failed to parse
        // as its snapshot and parses it again on every access and write, so both copies are reset. The parse error may
        // quote cache content (token fragments), so it is dropped.
        this.loaded = Promise.resolve(undefined);
        try {
          ctx.tokenCache.deserialize("");
        } catch {
          // An empty snapshot is not parsed; nothing to recover here.
        }
      }
    },
    afterCacheAccess: async (ctx: TokenCacheContext) => {
      if (!ctx.cacheHasChanged) return;
      const serialized = ctx.tokenCache.serialize();
      // Current before the write: an access while it is pending must rebuild memory from this state, not the one
      // before. Writes are queued in serialize order, so the last one stored is the last one serialized. On a failed
      // write the snapshot stays: memory is the truth, and the next write persists it.
      this.loaded = Promise.resolve(serialized);
      this.readFailed = false;
      await this.deps.secrets.writeMsalCache(serialized);
    },
  };

  private getApp(): PublicClientApplication {
    if (this.app) return this.app;
    const cfg: Configuration = {
      auth: { clientId: this.deps.clientId, authority: `${AUTHORITY_BASE}/organizations` },
      cache: { cachePlugin: this.cachePlugin },
      ...(this.deps.networkClient === undefined ? {} : { system: { networkClient: this.deps.networkClient } }),
    };
    this.app = this.deps.createApp ? this.deps.createApp(cfg) : new PublicClientApplication(cfg);
    return this.app;
  }

  /**
   * Before a sign-in writes the cache, reads it again if the last read failed. Memory is still empty then, so the
   * read loses nothing, and the write that follows keeps the accounts already stored instead of replacing them. Only
   * user-initiated sign-ins retry, never token requests, so a refused keychain prompt is not repeated in a loop.
   */
  private retryFailedRead(): void {
    if (!this.readFailed) return;
    this.readFailed = false;
    this.loaded = undefined;
  }

  private async requireStorage(): Promise<void> {
    if (!(await this.deps.secrets.isAvailable())) throw new Error("Secure storage is unavailable");
  }

  private async cacheAccounts(): Promise<MsalAccount[]> {
    const all = await this.getApp().getTokenCache().getAllAccounts();
    const seen = new Set<string>();
    return all.filter((a) => !seen.has(a.homeAccountId) && seen.add(a.homeAccountId));
  }

  /**
   * Picks one tenant profile of an account. getAllAccounts yields one entry per tenant profile and
   * acquireTokenSilent takes the cache realm from `account.tenantId`, not from `authority`, so the
   * profile must be chosen explicitly: the requested tenant, else the home tenant.
   */
  private async findProfile(accountId: string, tenantId?: string): Promise<MsalAccount | undefined> {
    const profiles = (await this.getApp().getTokenCache().getAllAccounts()).filter(
      (a) => a.homeAccountId === accountId,
    );
    if (profiles.length === 0) return undefined;
    const home = profiles.find((a) => a.tenantId === toAccountInfo(a).homeTenantId) ?? profiles[0];
    if (tenantId === undefined) return home;
    // No profile for the tenant yet: reuse the home one, retargeted so a cache miss refreshes against that tenant.
    return profiles.find((a) => a.tenantId === tenantId) ?? { ...home, tenantId };
  }

  async addAccount(): Promise<AccountInfo> {
    await this.requireStorage();
    this.retryFailedRead();
    const result = await this.getApp().acquireTokenInteractive({
      scopes: [ARM_SCOPE],
      openBrowser: this.deps.openBrowser,
      successTemplate: SUCCESS_TEMPLATE,
      errorTemplate: ERROR_TEMPLATE,
      prompt: "select_account",
    });
    if (!result.account) throw new Error("Sign-in did not return an account");
    const info = toAccountInfo(result.account);
    this.appendToOrder(info.accountId);
    return info;
  }

  private appendToOrder(accountId: string): void {
    const order = this.deps.getOrder();
    if (!order.includes(accountId)) this.deps.setOrder([...order, accountId]);
  }

  /** Returns the account the user signed in with, which may be another than the one hinted. */
  async signInTenant(accountId: string, tenantId: string): Promise<AccountInfo | undefined> {
    await this.requireStorage();
    this.retryFailedRead();
    const account = await this.findProfile(accountId);
    if (!account) throw new NeedsSignInError({ accountId, tenantId });
    const result = await this.getApp().acquireTokenInteractive({
      scopes: [ARM_SCOPE],
      authority: `${AUTHORITY_BASE}/${tenantId}`,
      loginHint: account.username,
      openBrowser: this.deps.openBrowser,
      successTemplate: SUCCESS_TEMPLATE,
      errorTemplate: ERROR_TEMPLATE,
    });
    // The login hint is only a hint: the user may pick another account in the browser, which is then a new one.
    if (!result.account) return undefined;
    const info = toAccountInfo(result.account);
    this.appendToOrder(info.accountId);
    return info;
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
    const account = await this.findProfile(accountId, tenantId);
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

  /**
   * Removes the account with every tenant profile and token. MSAL removes by home account ID and environment, so one
   * removal per environment the account is cached under.
   */
  async signOut(accountId: string): Promise<{ last: boolean }> {
    const cache = this.getApp().getTokenCache();
    const entries = (await cache.getAllAccounts()).filter((a) => a.homeAccountId === accountId);
    const byEnvironment = new Map(entries.map((a) => [a.environment, a]));
    for (const account of byEnvironment.values()) await cache.removeAccount(account);
    this.deps.setOrder(this.deps.getOrder().filter((id) => id !== accountId));
    const last = (await this.cacheAccounts()).length === 0;
    if (last) await this.deps.secrets.clearAll();
    return { last };
  }
}
