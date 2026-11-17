import {
  ClientAuthError,
  ClientAuthErrorCodes,
  type INetworkModule,
  type NetworkRequestOptions,
  type NetworkResponse,
} from "@azure/msal-node";

import type { Fetch } from "./arm-client";

/**
 * The host's HTTP client of the main process (`Main.Util.fetch`, contract C12), which applies the user's proxy and CA
 * settings. Node's global `fetch` applies none of them; it is used only on a host that has no `Main.Util.fetch`.
 */
export function hostFetch(util: { fetch?: unknown } | undefined, fallback: Fetch): Fetch {
  return typeof util?.fetch === "function" ? (util.fetch as Fetch) : fallback;
}

/** MSAL passes no timeout for POST (the token endpoint); this bounds it like one ARM call. */
const POST_TIMEOUT_MS = 30_000;

/**
 * MSAL's `INetworkModule` on top of `fetch`, mirroring MSAL's own `HttpClient`: GET honours the timeout MSAL passes,
 * POST sends the form body and is bounded at 30 s, the response body is parsed as JSON, and an error status is
 * returned for MSAL to judge. Failures carry no URL query, body or response text, which may hold tokens.
 */
export function createMsalNetworkClient(fetch: Fetch): INetworkModule {
  const send = async <T>(
    method: "GET" | "POST",
    url: string,
    options: NetworkRequestOptions | undefined,
    timeout?: number,
  ): Promise<NetworkResponse<T>> => {
    const correlationId = options?.correlationId ?? "";
    const controller = new AbortController();
    const timer = timeout ? setTimeout(() => controller.abort(), timeout) : undefined;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: new Headers(options?.headers ?? {}),
        signal: controller.signal,
        ...(method === "POST" ? { body: options?.body ?? "" } : {}),
      });
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "AbortError" ? "Request timeout" : "Network request failed";
      throw new ClientAuthError(ClientAuthErrorCodes.networkError, correlationId, reason);
    } finally {
      clearTimeout(timer);
    }
    let body: T;
    try {
      body = (await response.json()) as T;
    } catch {
      throw new ClientAuthError(ClientAuthErrorCodes.tokenParsingError, correlationId, "Failed to parse response");
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { headers, body, status: response.status };
  };

  return {
    sendGetRequestAsync: (url, options, timeout) => send("GET", url, options, timeout),
    sendPostRequestAsync: (url, options) => send("POST", url, options, POST_TIMEOUT_MS),
  };
}
