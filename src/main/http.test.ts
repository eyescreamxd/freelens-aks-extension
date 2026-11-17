import { describe, expect, it, vi } from "vitest";
import { createMsalNetworkClient, hostFetch } from "./http";

import type { Fetch } from "./arm-client";

const asFetch = (fn: unknown): Fetch => fn as Fetch;

describe("hostFetch", () => {
  it("prefers the host's Main.Util.fetch", () => {
    const host = asFetch(vi.fn());
    const fallback = asFetch(vi.fn());
    expect(hostFetch({ fetch: host }, fallback)).toBe(host);
  });

  it("falls back to the global fetch when the host has none", () => {
    const fallback = asFetch(vi.fn());
    expect(hostFetch(undefined, fallback)).toBe(fallback);
    expect(hostFetch({}, fallback)).toBe(fallback);
    expect(hostFetch({ fetch: "not a function" }, fallback)).toBe(fallback);
  });
});

describe("createMsalNetworkClient", () => {
  it("sends GET through the given fetch and answers with headers, JSON body and status", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ a: 1 }), { status: 200, headers: { "X-Ms-Request-Id": "r1" } }),
    );
    const client = createMsalNetworkClient(asFetch(fetch));
    const res = await client.sendGetRequestAsync<{ a: number }>("https://login.example/x", {
      headers: { Accept: "application/json" },
    });
    expect(res).toEqual({ status: 200, body: { a: 1 }, headers: expect.objectContaining({ "x-ms-request-id": "r1" }) });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://login.example/x");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("accept")).toBe("application/json");
    expect(init?.body).toBeUndefined();
  });

  it("sends POST with the body and passes error statuses through for MSAL to judge", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    const client = createMsalNetworkClient(asFetch(fetch));
    const res = await client.sendPostRequestAsync("https://login.example/token", { body: "grant_type=x" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "invalid_grant" });
    expect(fetch.mock.calls[0][1]?.method).toBe("POST");
    expect(fetch.mock.calls[0][1]?.body).toBe("grant_type=x");
  });

  it("turns a network failure into an MSAL network error without the request body", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const client = createMsalNetworkClient(asFetch(fetch));
    const failure = client.sendPostRequestAsync("https://login.example/token", { body: "refresh_token=SECRET" });
    await expect(failure).rejects.toMatchObject({ errorCode: "network_error" });
    await expect(failure).rejects.not.toThrow(/SECRET/);
  });

  it("aborts a GET after the timeout MSAL asks for", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      );
      const client = createMsalNetworkClient(asFetch(fetch));
      const pending = client.sendGetRequestAsync("https://login.example/x", undefined, 1000);
      const assertion = expect(pending).rejects.toMatchObject({ errorCode: "network_error" });
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a token POST after 30 seconds, which MSAL does not bound itself", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      );
      const client = createMsalNetworkClient(asFetch(fetch));
      const pending = client.sendPostRequestAsync("https://login.example/token", { body: "grant_type=x" });
      const assertion = expect(pending).rejects.toMatchObject({ errorCode: "network_error" });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A fetch whose response headers arrive at once and whose body never ends unless the request is aborted. */
  const hangingBody = () =>
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"access_token":'));
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200 });
    });

  it("keeps the timeout running while the response body is read", async () => {
    vi.useFakeTimers();
    try {
      const client = createMsalNetworkClient(asFetch(hangingBody()));
      const pending = client.sendPostRequestAsync("https://login.example/token", { body: "grant_type=x" });
      const assertion = expect(pending).rejects.toMatchObject({ errorCode: "network_error" });
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a GET at 30 seconds when MSAL passes no timeout", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      );
      const client = createMsalNetworkClient(asFetch(fetch));
      const pending = client.sendGetRequestAsync("https://login.example/x");
      const assertion = expect(pending).rejects.toMatchObject({ errorCode: "network_error" });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an unparsable body without echoing it", async () => {
    const fetch = vi.fn(async () => new Response("<html>SECRET</html>", { status: 200 }));
    const client = createMsalNetworkClient(asFetch(fetch));
    const failure = client.sendGetRequestAsync("https://login.example/x");
    await expect(failure).rejects.toThrow();
    await expect(failure).rejects.not.toThrow(/SECRET/);
  });
});
