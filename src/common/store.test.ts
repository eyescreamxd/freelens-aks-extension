import { describe, expect, it } from "vitest";
import { AZURE_CLI_CLIENT_ID } from "./model";
import { AksStore } from "./store";

describe("AksStore", () => {
  it("has the documented defaults", () => {
    const s = new AksStore();
    expect(s.toJSON()).toEqual({
      clientId: AZURE_CLI_CLIENT_ID,
      concurrency: 4,
      accountOrder: [],
      endpointId: undefined,
      clusters: {},
      overrides: {},
      clusterInfo: {},
      lastRefresh: undefined,
    });
  });

  it("round-trips through fromStore/toJSON and mutators", () => {
    const s = new AksStore();
    s.setAccountOrder(["a"]);
    s.setEndpointId("0123456789abcdef");
    s.setInfo("k", { endpoints: { public: { server: "https://x:443", certificateAuthorityData: "Q0E=" } } });
    s.setOverrides("k", { mode: "admin" });
    s.setLastRefresh("2026-11-17T00:00:00Z");
    const json = s.toJSON();
    const t = new AksStore();
    t.fromStore(json);
    expect(t.toJSON()).toEqual(json);
    s.setOverrides("k", undefined);
    expect(s.overrides).toEqual({});
  });
});

describe("AksStore concurrency", () => {
  it("clamps a stored value that is out of range or not a number", () => {
    const s = new AksStore();
    s.fromStore({ concurrency: Number.NaN });
    expect(s.concurrency).toBe(4);
    s.fromStore({ concurrency: 99 });
    expect(s.concurrency).toBe(16);
  });
});
