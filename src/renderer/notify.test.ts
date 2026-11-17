import { describe, expect, it, vi } from "vitest";
import { createSignInNotifier } from "./notify";

import type { AksStatus } from "../common/ipc";
import type { TenantStatus } from "../common/model";

const withTenant = (state: TenantStatus["state"]): AksStatus => ({
  storage: "available",
  helper: "ok",
  endpoint: "ok",
  refreshing: false,
  signingIn: false,
  accounts: [{ accountId: "a", username: "u", state: "ok", tenants: [{ tenantId: "t", displayName: "T", state }] }],
});

describe("createSignInNotifier", () => {
  it("notifies once per new need, again after it clears", () => {
    const notify = vi.fn();
    const handle = createSignInNotifier(notify);
    handle(withTenant("ok"));
    expect(notify).not.toHaveBeenCalled();
    handle(withTenant("needs-sign-in"));
    handle(withTenant("needs-sign-in"));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("Sign in to Azure again");
    handle(withTenant("ok"));
    handle(withTenant("needs-sign-in"));
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
