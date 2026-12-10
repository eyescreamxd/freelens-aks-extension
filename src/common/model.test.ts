import { describe, expect, it } from "vitest";
import {
  type AksCluster,
  AZURE_CLI_CLIENT_ID,
  authLabel,
  availableModes,
  clampConcurrency,
  isValidClientId,
  resolveClientId,
  selectAccount,
  selectAuthMode,
  selectServerKind,
} from "./model";

function cluster(partial: Partial<AksCluster> = {}): AksCluster {
  return {
    key: "k",
    resourceId: "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c",
    name: "c",
    tenantId: "t",
    tenantName: "tenant",
    subscriptionId: "s",
    subscriptionName: "sub",
    resourceGroup: "rg",
    location: "westeurope",
    kubernetesVersion: "1.30.0",
    powerState: "Running",
    aadManaged: false,
    aadLegacy: false,
    azureRbac: false,
    localAccountsDisabled: false,
    privateCluster: false,
    fqdn: "x.hcp.example",
    accountIds: ["a"],
    ...partial,
  };
}

describe("auth mode", () => {
  it("offers entra then admin for managed AAD with local accounts", () => {
    const c = cluster({ aadManaged: true });
    expect(availableModes(c)).toEqual(["entra", "admin"]);
    expect(selectAuthMode(c)).toBe("entra");
    expect(selectAuthMode(c, { mode: "admin" })).toBe("admin");
  });

  it("labels azure rbac", () => {
    expect(authLabel(cluster({ aadManaged: true, azureRbac: true }))).toBe("entra-azure-rbac");
    expect(authLabel(cluster({ aadManaged: true }))).toBe("entra");
    expect(authLabel(cluster({ aadManaged: true, azureRbac: true }), { mode: "admin" })).toBe("admin");
  });

  it("legacy AAD only allows admin and ignores entra override", () => {
    const c = cluster({ aadLegacy: true });
    expect(availableModes(c)).toEqual(["admin"]);
    expect(selectAuthMode(c, { mode: "entra" })).toBe("admin");
  });

  it("is unavailable without any usable mode", () => {
    const legacy = cluster({ aadLegacy: true, localAccountsDisabled: true });
    expect(availableModes(legacy)).toEqual([]);
    expect(selectAuthMode(legacy)).toBeUndefined();
    expect(authLabel(legacy)).toBe("unavailable");
    expect(selectAuthMode(cluster({ localAccountsDisabled: true }))).toBeUndefined();
  });

  it("offers only admin without AAD when local accounts are allowed, and labels it admin", () => {
    const c = cluster();
    expect(availableModes(c)).toEqual(["admin"]);
    expect(selectAuthMode(c, { mode: "entra" })).toBe("admin");
    expect(authLabel(c)).toBe("admin");
  });

  it("labels a legacy AAD cluster admin", () => {
    expect(authLabel(cluster({ aadLegacy: true }))).toBe("admin");
    expect(authLabel(cluster({ aadLegacy: true }), { mode: "entra" })).toBe("admin");
  });

  it("managed AAD with local accounts disabled is entra only", () => {
    expect(availableModes(cluster({ aadManaged: true, localAccountsDisabled: true }))).toEqual(["entra"]);
  });
});

describe("selectAccount", () => {
  it("picks first, honours valid override, ignores invalid", () => {
    const c = cluster({ accountIds: ["a", "b"] });
    expect(selectAccount(c)).toBe("a");
    expect(selectAccount(c, { accountId: "b" })).toBe("b");
    expect(selectAccount(c, { accountId: "x" })).toBe("a");
    expect(selectAccount(cluster({ accountIds: [] }))).toBeUndefined();
  });
});

describe("selectServerKind", () => {
  it("prefers public, falls back to private", () => {
    expect(selectServerKind(cluster())).toBe("public");
    expect(selectServerKind(cluster({ fqdn: undefined, privateFqdn: "p.privatelink.example" }))).toBe("private");
    expect(selectServerKind(cluster({ privateFqdn: "p.example" }), { server: "private" })).toBe("private");
    expect(selectServerKind(cluster({ fqdn: undefined, privateFqdn: "p.example" }), { server: "public" })).toBe(
      "private",
    );
    expect(selectServerKind(cluster({ fqdn: undefined }))).toBeUndefined();
  });
});

describe("client ID validation", () => {
  it("accepts a GUID and falls back to the default for anything else", () => {
    const good = "11111111-2222-3333-4444-555555555555";
    expect(resolveClientId(good)).toEqual({ clientId: good, invalid: false });
    expect(resolveClientId("04B07795-8DDB-461A-BBEE-02F9E1BF7B46").invalid).toBe(false);
    expect(resolveClientId("oops")).toEqual({ clientId: AZURE_CLI_CLIENT_ID, invalid: true });
    expect(resolveClientId("")).toEqual({ clientId: AZURE_CLI_CLIENT_ID, invalid: true });
    expect(isValidClientId("1111111-2222-3333-4444-555555555555")).toBe(false);
  });
});

describe("clampConcurrency", () => {
  it("keeps whole numbers in 1..16", () => {
    expect(clampConcurrency(1)).toBe(1);
    expect(clampConcurrency(8)).toBe(8);
    expect(clampConcurrency(16)).toBe(16);
  });

  it("clamps out-of-range values and truncates fractions", () => {
    expect(clampConcurrency(0)).toBe(1);
    expect(clampConcurrency(-3)).toBe(1);
    expect(clampConcurrency(64)).toBe(16);
    expect(clampConcurrency(2.7)).toBe(2);
  });

  it("falls back to 4 for anything that is not a finite number", () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, "8", {}]) {
      expect(clampConcurrency(v)).toBe(4);
    }
  });
});
