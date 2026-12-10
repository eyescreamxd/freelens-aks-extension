import { describe, expect, it, vi } from "vitest";
import { createProblemNotifier, createSignInNotifier, ENDPOINT_FAILED, HELPER_FAILED } from "./notify";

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

const withParts = (helper: AksStatus["helper"], endpoint: AksStatus["endpoint"]): AksStatus => ({
  ...withTenant("ok"),
  helper,
  endpoint,
});

describe("createProblemNotifier", () => {
  it("notifies once when the helper or the endpoint fails, and again after it recovers and fails", () => {
    const notify = vi.fn();
    const handle = createProblemNotifier(notify);
    handle(withParts("checking", "stopped"));
    expect(notify).not.toHaveBeenCalled();
    handle(withParts("failed", "ok"));
    handle(withParts("failed", "ok"));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(HELPER_FAILED);
    handle(withParts("failed", "failed"));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(ENDPOINT_FAILED);
    handle(withParts("ok", "ok"));
    handle(withParts("failed", "ok"));
    expect(notify).toHaveBeenCalledTimes(3);
  });
});
