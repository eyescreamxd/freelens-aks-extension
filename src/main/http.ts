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

/** MSAL passes no timeout for POST (the token endpoint), and may pass none for GET; this bounds them like one ARM call. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * MSAL's `INetworkModule` on top of `fetch`, mirroring MSAL's own `HttpClient`: GET honours the timeout MSAL passes
 * (30 s when it passes none), POST sends the form body and is bounded at 30 s, the bound covers reading the body too,
 * the response body is parsed as JSON, and an error status is returned for MSAL to judge. Failures carry no URL query, body or response text, which may hold tokens.
 */
export function createMsalNetworkClient(fetch: Fetch): INetworkModule {
  const send = async <T>(
    method: "GET" | "POST",
    url: string,
    options: NetworkRequestOptions | undefined,
    timeout: number,
  ): Promise<NetworkResponse<T>> => {
    const correlationId = options?.correlationId ?? "";
    const controller = new AbortController();
    // Cleared only once the body is read: a server that sends headers and then stalls is bounded too.
    const timer = setTimeout(() => controller.abort(), timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS);
    let response: Response;
    let body: T;
    try {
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
      }
      try {
        body = (await response.json()) as T;
      } catch {
        if (controller.signal.aborted) {
          throw new ClientAuthError(ClientAuthErrorCodes.networkError, correlationId, "Request timeout");
        }
        throw new ClientAuthError(ClientAuthErrorCodes.tokenParsingError, correlationId, "Failed to parse response");
      }
    } finally {
      clearTimeout(timer);
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { headers, body, status: response.status };
  };

  return {
    sendGetRequestAsync: (url, options, timeout) => send("GET", url, options, timeout ?? DEFAULT_TIMEOUT_MS),
    sendPostRequestAsync: (url, options) => send("POST", url, options, DEFAULT_TIMEOUT_MS),
  };
}
