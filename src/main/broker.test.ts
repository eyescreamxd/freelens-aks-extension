import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { AKS_SCOPE, NeedsSignInError } from "./auth";
import { CredentialBroker } from "./broker";

import type { AksCluster, ClusterInfo, ClusterOverrides } from "../common/model";
import type { AdminSecret } from "./kubeconfig";

// Public self-signed test certificate (EC P-256, CN=test), generated once with openssl; no private key is kept.
// Node cannot mint certificates, so a committed fixture with a known validTo is used and the expiry cases are
// driven by the injected clock instead.
const CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBdTCCARugAwIBAgIUSRibO54sCVAucB0lsvwSnSJnxFAwCgYIKoZIzj0EAwIw
DzENMAsGA1UEAwwEdGVzdDAgFw0yNjExMTcxNjM0MjhaGA8yMTI2MTAyNDE2MzQy
OFowDzENMAsGA1UEAwwEdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABKXZ
9aGjrMV35PxTasdy+cR6rq/wux5ohaeS84k9a/uP3HbfafrS+Vb/y6g6RFkRnf8I
ku4pHOMWQftR0+lYZvGjUzBRMB0GA1UdDgQWBBTXsCT0pZpl9rlWJq2dk1s6XYas
MjAfBgNVHSMEGDAWgBTXsCT0pZpl9rlWJq2dk1s6XYasMjAPBgNVHRMBAf8EBTAD
AQH/MAoGCCqGSM49BAMCA0gAMEUCIQDV+0CHdBegyPMn/oWnXl4ARoXpRMMk7sAM
qm3hs7EKfAIgVgUCd2Ey8uvqfR7t4+lbEmcdOiB1STMk06RbCHZiDIY=
-----END CERTIFICATE-----
`;
const VALID_TO = new Date("2126-10-24T16:34:28.000Z");
const KEY_PEM = "-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----\n";
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

function kubeconfigB64(): string {
  return b64(
    stringify({
      clusters: [{ name: "c", cluster: { server: "https://x:443", "certificate-authority-data": b64("ca") } }],
      users: [
        {
          name: "u",
          user: { "client-certificate-data": b64(CERT_PEM), "client-key-data": b64(KEY_PEM), token: "adm-tok" },
        },
      ],
    }),
  );
}

const cluster = (over: Partial<AksCluster> = {}): AksCluster => ({
  key: "k1",
  resourceId: "/subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/c",
  name: "c",
  tenantId: "t1",
  tenantName: "T",
  subscriptionId: "s",
  subscriptionName: "S",
  resourceGroup: "g",
  location: "westeurope",
  kubernetesVersion: "1.30",
  powerState: "Running",
  aadManaged: true,
  aadLegacy: false,
  azureRbac: false,
  localAccountsDisabled: false,
  privateCluster: false,
  fqdn: "pub.example",
  accountIds: ["a"],
  ...over,
});

/** setup()'s clock is 2026-11-17T00:00Z: a token-only secret fetched an hour before expires 23 hours after it. */
const FETCHED_AT = "2026-11-16T23:00:00.000Z";
const TOKEN_EXPIRY = "2026-11-17T23:00:00.000Z";

const okInfo: ClusterInfo = {
  endpoints: { public: { server: "https://pub.example:443", certificateAuthorityData: "x" } },
};

const fetched = (user: Record<string, string>): string =>
  b64(
    stringify({
      clusters: [{ name: "c", cluster: { server: "https://x:443", "certificate-authority-data": "Y2E=" } }],
      users: [{ name: "u", user }],
    }),
  );

function setup(
  opts: {
    c?: Partial<AksCluster>;
    o?: ClusterOverrides;
    info?: ClusterInfo;
    now?: Date;
    /** Awaited inside every cache read, to interleave a reset with it. */
    beforeGet?: () => Promise<void>;
    /** Awaited inside every cache write, after the secret is stored, to interleave a reset with it. */
    afterSet?: () => Promise<void>;
    /** Whether the API server answers; omitted, no check runs. */
    reachable?: boolean;
    needsSignIn?: boolean;
  } = {},
) {
  const store = new Map<string, AdminSecret>();
  const getAdminCalls = vi.fn();
  const needsSignIn = vi.fn((_accountId: string, _tenantId: string) => opts.needsSignIn ?? false);
  const getToken = vi.fn(async () => ({ token: "entra-tok", expiresOn: new Date("2030-01-01T00:00:00Z") }));
  const listAdminCredential = vi.fn(async () => kubeconfigB64());
  const armFor = vi.fn((_: string) => ({ listAdminCredential }));
  const onNeedsSignIn = vi.fn();
  const checkReachable = vi.fn(async (_server: string) => opts.reachable ?? true);
  const log = vi.fn((_message: string) => undefined);
  const c = cluster(opts.c);
  const broker = new CredentialBroker({
    auth: { getToken },
    armFor,
    secrets: {
      getAdmin: async (k) => {
        getAdminCalls(k);
        await opts.beforeGet?.();
        return store.get(k);
      },
      setAdmin: async (k, s) => {
        store.set(k, s);
        await opts.afterSet?.();
      },
      deleteAdmin: async (k) => void store.delete(k),
    },
    getCluster: (k) => (k === c.key ? c : undefined),
    getOverrides: () => opts.o,
    getInfo: () => opts.info ?? okInfo,
    onNeedsSignIn,
    needsSignIn,
    now: () => opts.now ?? new Date("2026-11-17T00:00:00Z"),
    checkReachable: opts.reachable === undefined ? undefined : checkReachable,
    log,
  });
  return {
    broker,
    store,
    getToken,
    listAdminCredential,
    armFor,
    onNeedsSignIn,
    needsSignIn,
    getAdminCalls,
    checkReachable,
    log,
  };
}

describe("CredentialBroker reachability", () => {
  it("hands out no credential when the API server does not answer, and says the cluster allows only some IPs", async () => {
    const s = setup({ c: { ipRestricted: true }, reachable: false });
    const failure = s.broker.resolve("k1");
    await expect(failure).rejects.toThrow(
      "does not answer from this network. The cluster allows only some IP addresses, and this machine's public address is not one of them",
    );
    await expect(failure).rejects.not.toThrow(/\d+\.\d+\.\d+\.\d+/);
    expect(s.getToken).not.toHaveBeenCalled();
    expect(s.checkReachable).toHaveBeenCalledWith(okInfo.endpoints.public?.server);
    expect(s.log).toHaveBeenCalledWith(expect.stringContaining("does not answer from this network"));
  });

  it("says a private cluster needs a network path to its virtual network", async () => {
    const s = setup({ c: { privateCluster: true }, reachable: false });
    await expect(s.broker.resolve("k1")).rejects.toThrow("private");
  });

  it("names a plain network failure for a cluster with no restriction", async () => {
    const s = setup({ reachable: false });
    await expect(s.broker.resolve("k1")).rejects.toThrow("Check this machine's network connection");
  });

  it("hands out the credential when the API server answers", async () => {
    const s = setup({ c: { ipRestricted: true }, reachable: true });
    await expect(s.broker.resolve("k1")).resolves.toMatchObject({ token: "entra-tok" });
  });
});

describe("CredentialBroker entra", () => {
  it("hands out no token that a sign-out overtook while it was fetched", async () => {
    const s = setup();
    let release!: () => void;
    s.getToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ token: "late-tok", expiresOn: new Date("2030-01-01T00:00:00Z") });
        }),
    );
    const before = s.broker.resolve("k1");
    await vi.waitFor(() => expect(s.getToken).toHaveBeenCalledTimes(1));
    await s.broker.withAdminWritesBlocked(async () => {
      release();
      await expect(before).rejects.toThrow("signed out or reset during the request");
    });
    // A request after the sign-out is served again.
    await expect(s.broker.resolve("k1")).resolves.toMatchObject({ token: "entra-tok" });
  });

  it("returns the AKS token with expiry", async () => {
    const s = setup();
    expect(await s.broker.resolve("k1")).toEqual({
      token: "entra-tok",
      expirationTimestamp: "2030-01-01T00:00:00.000Z",
    });
    expect(s.getToken).toHaveBeenCalledWith(AKS_SCOPE, "a", "t1");
  });

  it("uses the overridden account", async () => {
    const s = setup({ c: { accountIds: ["a", "b"] }, o: { accountId: "b" } });
    await s.broker.resolve("k1");
    expect(s.getToken).toHaveBeenCalledWith(AKS_SCOPE, "b", "t1");
  });

  it("reports sign-in needed", async () => {
    const s = setup();
    s.getToken.mockRejectedValueOnce(new NeedsSignInError({ accountId: "a", tenantId: "t1" }));
    await expect(s.broker.resolve("k1")).rejects.toThrow("Sign in to Azure again in Freelens (AKS connector)");
    expect(s.onNeedsSignIn).toHaveBeenCalledWith("a", "t1");
  });
});

describe("CredentialBroker rejections", () => {
  it("unknown cluster", async () => {
    await expect(setup().broker.resolve("nope")).rejects.toThrow("Unknown cluster");
  });

  it("no accounts", async () => {
    await expect(setup({ c: { accountIds: [] } }).broker.resolve("k1")).rejects.toThrow(
      "No signed-in Azure account can reach this cluster",
    );
  });

  it("no endpoint skips ARM", async () => {
    const error = "no access to cluster config: listClusterAdminCredential denied (403)";
    const s = setup({ c: { aadManaged: false }, info: { endpoints: {}, error } });
    // The helper says which call Azure refused, so the role to ask for is clear.
    await expect(s.broker.resolve("k1")).rejects.toThrow(
      `No access to this cluster's configuration (${error}); ask for the Azure role, then refresh`,
    );
    expect(s.listAdminCredential).not.toHaveBeenCalled();
  });

  it("a failed fetch of the configuration says why, and skips ARM", async () => {
    const error = "ARM POST /subscriptions/s/x/listClusterUserCredential failed: 400 BadRequest";
    const s = setup({ c: { aadManaged: false }, info: { endpoints: {}, error, retry: true } });
    await expect(s.broker.resolve("k1")).rejects.toThrow(
      `The cluster's configuration could not be fetched; refresh to try again (${error})`,
    );
    expect(s.listAdminCredential).not.toHaveBeenCalled();
  });

  it("no endpoint info at all, or an empty one, skips ARM", async () => {
    for (const info of [undefined, { endpoints: {} }]) {
      const s = setup({ c: { aadManaged: false } });
      const broker = new CredentialBroker({
        auth: { getToken: s.getToken },
        armFor: s.armFor,
        secrets: { getAdmin: vi.fn(), setAdmin: vi.fn(), deleteAdmin: vi.fn() },
        getCluster: () => cluster({ aadManaged: false }),
        getOverrides: () => undefined,
        getInfo: () => info,
        onNeedsSignIn: vi.fn(),
        needsSignIn: () => false,
      });
      await expect(broker.resolve("k1")).rejects.toThrow("No access to this cluster's configuration");
      expect(s.listAdminCredential).not.toHaveBeenCalled();
      expect(s.getToken).not.toHaveBeenCalled();
    }
  });

  it("no API server address for an admin fetch", async () => {
    const s = setup({ c: { aadManaged: false, fqdn: undefined, privateFqdn: undefined } });
    await expect(s.broker.resolve("k1")).rejects.toThrow("Cluster has no reachable API server address");
    expect(s.listAdminCredential).not.toHaveBeenCalled();
  });

  it("passes an entra token error that is not a sign-in request through unchanged", async () => {
    const s = setup();
    const boom = new Error("AADSTS50000: service unavailable");
    s.getToken.mockRejectedValueOnce(boom);
    await expect(s.broker.resolve("k1")).rejects.toBe(boom);
    expect(s.onNeedsSignIn).not.toHaveBeenCalled();
  });

  it("no supported mode", async () => {
    const s = setup({ c: { aadManaged: false, localAccountsDisabled: true } });
    await expect(s.broker.resolve("k1")).rejects.toThrow("Cluster cannot be connected: no supported sign-in mode");
  });
});

describe("CredentialBroker admin", () => {
  const admin = { c: { aadManaged: false } };

  it("fetches, caches and returns PEM with cert expiry", async () => {
    const s = setup(admin);
    const status = await s.broker.resolve("k1");
    expect(status).toEqual({
      clientCertificateData: CERT_PEM,
      clientKeyData: KEY_PEM,
      token: "adm-tok",
      expirationTimestamp: VALID_TO.toISOString(),
    });
    expect(s.listAdminCredential).toHaveBeenCalledWith("t1", cluster().resourceId, false);
    expect(s.armFor).toHaveBeenCalledWith("a");
    expect(s.store.get("k1")?.clientCertificateData).toBe(CERT_PEM);
  });

  it("refuses a cached admin secret while the account must sign in again, without reading the cache", async () => {
    const s = setup({ ...admin, needsSignIn: true });
    s.store.set("k1", { token: "cached-adm-tok", fetchedAt: FETCHED_AT });
    await expect(s.broker.resolve("k1")).rejects.toThrow("Sign in to Azure again in Freelens (AKS connector)");
    expect(s.needsSignIn).toHaveBeenCalledWith("a", "t1");
    expect(s.getAdminCalls).not.toHaveBeenCalled();
    expect(s.listAdminCredential).not.toHaveBeenCalled();
  });

  it("serves the cached admin secret when the account is signed in", async () => {
    const s = setup({ ...admin, needsSignIn: false });
    s.store.set("k1", { token: "cached-adm-tok", fetchedAt: FETCHED_AT });
    await expect(s.broker.resolve("k1")).resolves.toEqual({
      token: "cached-adm-tok",
      expirationTimestamp: TOKEN_EXPIRY,
    });
  });

  it("uses the cache without calling ARM", async () => {
    const s = setup(admin);
    await s.broker.resolve("k1");
    await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
  });

  it("refetches when the cached cert expires within 30 minutes", async () => {
    const s = setup({ ...admin, now: new Date(VALID_TO.getTime() - 30 * 60_000) });
    s.store.set("k1", { clientCertificateData: CERT_PEM, clientKeyData: "old" });
    const status = await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
    expect(status.clientKeyData).toBe(KEY_PEM);
    expect(s.store.get("k1")?.clientKeyData).toBe(KEY_PEM);
  });

  it("keeps a cached cert expiring in 61 minutes and refetches one expiring in 59", async () => {
    const keep = setup({ ...admin, now: new Date(VALID_TO.getTime() - 61 * 60_000) });
    keep.store.set("k1", { clientCertificateData: CERT_PEM, clientKeyData: "cached" });
    expect((await keep.broker.resolve("k1")).clientKeyData).toBe("cached");
    expect(keep.listAdminCredential).not.toHaveBeenCalled();

    const refetch = setup({ ...admin, now: new Date(VALID_TO.getTime() - 59 * 60_000) });
    refetch.store.set("k1", { clientCertificateData: CERT_PEM, clientKeyData: "cached" });
    expect((await refetch.broker.resolve("k1")).clientKeyData).toBe(KEY_PEM);
    expect(refetch.listAdminCredential).toHaveBeenCalledTimes(1);
    expect(refetch.store.get("k1")).toEqual({
      clientCertificateData: CERT_PEM,
      clientKeyData: KEY_PEM,
      token: "adm-tok",
      fetchedAt: new Date(VALID_TO.getTime() - 59 * 60_000).toISOString(),
    });
  });

  it("refetches when the cached cert is expired", async () => {
    const s = setup({ ...admin, now: new Date(VALID_TO.getTime() + 86_400_000) });
    s.store.set("k1", { clientCertificateData: CERT_PEM });
    await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
  });

  it("refetches when the cached cert is unparsable", async () => {
    const s = setup(admin);
    s.store.set("k1", { clientCertificateData: "garbage" });
    await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
  });

  it("keeps a token-only cache younger than 24 hours and gives it the 24-hour expiry", async () => {
    const s = setup(admin);
    s.store.set("k1", { token: "t", fetchedAt: FETCHED_AT });
    expect(await s.broker.resolve("k1")).toEqual({ token: "t", expirationTimestamp: TOKEN_EXPIRY });
    expect(s.listAdminCredential).not.toHaveBeenCalled();
  });

  it.each([
    ["without a fetch time", { token: "t" }],
    ["fetched 23 hours ago (within the expiry window)", { token: "t", fetchedAt: "2026-11-16T01:00:00.000Z" }],
    ["fetched 25 hours ago", { token: "t", fetchedAt: "2026-11-15T23:00:00.000Z" }],
    ["with an unparsable fetch time", { token: "t", fetchedAt: "yesterday" }],
    ["fetched in the future", { token: "t", fetchedAt: "2026-11-18T00:00:00.000Z" }],
  ])("refetches a token-only cache %s", async (_name, cached) => {
    const s = setup(admin);
    s.listAdminCredential.mockResolvedValueOnce(fetched({ token: "fresh" }));
    s.store.set("k1", cached);
    expect(await s.broker.resolve("k1")).toEqual({ token: "fresh", expirationTimestamp: "2026-11-18T00:00:00.000Z" });
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
    expect(s.store.get("k1")).toEqual({ token: "fresh", fetchedAt: "2026-11-17T00:00:00.000Z" });
  });

  it("calls ARM again after resetAdmin", async () => {
    const s = setup(admin);
    await s.broker.resolve("k1");
    await s.broker.resetAdmin("k1");
    await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight fetch between concurrent calls", async () => {
    const s = setup(admin);
    const [a, b] = await Promise.all([s.broker.resolve("k1"), s.broker.resolve("k1")]);
    expect(a).toEqual(b);
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failed fetch in flight", async () => {
    const s = setup(admin);
    s.listAdminCredential.mockRejectedValueOnce(new Error("arm down"));
    await expect(s.broker.resolve("k1")).rejects.toThrow("arm down");
    await expect(s.broker.resolve("k1")).resolves.toBeDefined();
  });

  const ERR = "Cluster admin credential contains no usable credential";

  it.each([
    ["empty secret", {}],
    ["cert without key", { "client-certificate-data": b64(CERT_PEM) }],
    ["unparsable cert", { "client-certificate-data": b64("junk"), "client-key-data": b64(KEY_PEM) }],
  ])("rejects a fetched %s without caching", async (_name, user) => {
    const s = setup(admin);
    s.listAdminCredential.mockResolvedValueOnce(fetched(user));
    await expect(s.broker.resolve("k1")).rejects.toThrow(ERR);
    expect(s.store.size).toBe(0);
  });

  it("refetches when the cached secret is empty", async () => {
    const s = setup(admin);
    s.store.set("k1", {});
    await s.broker.resolve("k1");
    expect(s.listAdminCredential).toHaveBeenCalledTimes(1);
  });

  /** An ARM fetch the test releases by hand, to interleave a reset or sign-out with it. */
  function gatedFetch(s: ReturnType<typeof setup>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.listAdminCredential.mockImplementationOnce(async () => {
      await gate;
      return kubeconfigB64();
    });
    return () => release();
  }

  it("does not cache an admin fetch that resolves after resetAdmin, and fails that request", async () => {
    const s = setup(admin);
    const release = gatedFetch(s);
    const pending = s.broker.resolve("k1");
    await vi.waitFor(() => expect(s.listAdminCredential).toHaveBeenCalledTimes(1));
    await s.broker.resetAdmin("k1");
    release();
    await expect(pending).rejects.toThrow("Admin credentials were reset");
    expect(s.store.has("k1")).toBe(false);
  });

  it("does not cache an admin fetch that resolves after invalidateAll (sign-out)", async () => {
    const s = setup(admin);
    const release = gatedFetch(s);
    const pending = s.broker.resolve("k1");
    await vi.waitFor(() => expect(s.listAdminCredential).toHaveBeenCalledTimes(1));
    s.broker.invalidateAll();
    s.store.clear(); // the last sign-out's clearAll
    release();
    await expect(pending).rejects.toThrow("Admin credentials were reset");
    expect(s.store.size).toBe(0);
  });

  it("starts a new fetch after resetAdmin instead of joining the stale one", async () => {
    const s = setup(admin);
    const release = gatedFetch(s);
    const stale = s.broker.resolve("k1").catch(() => undefined);
    await vi.waitFor(() => expect(s.listAdminCredential).toHaveBeenCalledTimes(1));
    await s.broker.resetAdmin("k1");
    await expect(s.broker.resolve("k1")).resolves.toMatchObject({ clientKeyData: KEY_PEM });
    expect(s.listAdminCredential).toHaveBeenCalledTimes(2);
    release();
    await stale;
    // The fresh fetch cached its secret; the stale one did not overwrite or remove it.
    expect(s.store.has("k1")).toBe(true);
  });

  it("does not hand out a cached secret whose read was overtaken by resetAdmin", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const s = setup({ ...admin, beforeGet: () => gate });
    s.store.set("k1", { token: "cached-adm-tok", fetchedAt: FETCHED_AT });
    const pending = s.broker.resolve("k1");
    await s.broker.resetAdmin("k1");
    release();
    await expect(pending).rejects.toThrow("Admin credentials were reset");
    expect(s.listAdminCredential).not.toHaveBeenCalled();
    expect(s.store.has("k1")).toBe(false);
  });

  it("neither caches nor answers while withAdminWritesBlocked runs, nor for a fetch begun inside it", async () => {
    const s = setup(admin);
    s.store.set("k1", { token: "cached-adm-tok", fetchedAt: FETCHED_AT });
    const release = gatedFetch(s);
    const before = s.broker.resolve("k1");
    let during: Promise<unknown> | undefined;
    await s.broker.withAdminWritesBlocked(async () => {
      s.store.clear(); // the sign-out deletes every key
      during = s.broker.resolve("k1");
      await expect(during).rejects.toThrow("Admin credentials were reset");
    });
    await expect(before).rejects.toThrow("Admin credentials were reset");
    release();
    expect(s.store.size).toBe(0);
  });

  it("hands out no admin secret when a sign-out begins while its cache write is pending", async () => {
    let signOut: Promise<void> | undefined;
    let s!: ReturnType<typeof setup>;
    s = setup({
      ...admin,
      afterSet: async () => {
        // The sign-out starts while the write is queued; it deletes the stored copy itself.
        signOut = s.broker.withAdminWritesBlocked(async () => {
          s.store.clear();
        });
        await signOut;
      },
    });
    await expect(s.broker.resolve("k1")).rejects.toThrow("Admin credentials were reset");
    await signOut;
    expect(s.store.size).toBe(0);
  });

  it("serves admin requests again once withAdminWritesBlocked returns, even when its task failed", async () => {
    const s = setup(admin);
    await expect(
      s.broker.withAdminWritesBlocked(async () => {
        throw new Error("sign-out failed");
      }),
    ).rejects.toThrow("sign-out failed");
    await expect(s.broker.resolve("k1")).resolves.toMatchObject({ token: "adm-tok" });
    expect(s.store.has("k1")).toBe(true);
  });
});
