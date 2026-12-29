import { connect as netConnect } from "node:net";

/** How long the connection may take; the host gives the whole connect 30 s. */
const TIMEOUT_MS = 5_000;

const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];

interface SocketLike {
  on(event: "connect" | "error", listener: () => void): unknown;
  setTimeout(ms: number, listener: () => void): unknown;
  destroy(): void;
}

/**
 * Returns a check of whether the API server at `server` accepts a TCP connection from this machine, done before a
 * credential is handed out. A cluster that allows only some IP addresses, or a private one, then fails with its real
 * reason instead of the host's 30 s timeout. Behind a proxy the check answers true without connecting: the direct
 * connection would not take the path that kubectl takes. Never rejects.
 */
export function createReachabilityCheck(deps: {
  env: NodeJS.ProcessEnv;
  connect?: (options: { host: string; port: number }) => SocketLike;
  timeoutMs?: number;
}): (server: string) => Promise<boolean> {
  const connect = deps.connect ?? ((options) => netConnect(options));
  const proxied = PROXY_VARIABLES.some((name) => (deps.env[name] ?? "") !== "");
  return async (server) => {
    if (proxied) return true;
    let url: URL;
    try {
      url = new URL(server);
    } catch {
      return true;
    }
    const port = url.port === "" ? 443 : Number(url.port);
    return new Promise<boolean>((resolve) => {
      const socket = connect({ host: url.hostname, port });
      const finish = (reachable: boolean): void => {
        socket.destroy();
        resolve(reachable);
      };
      socket.setTimeout(deps.timeoutMs ?? TIMEOUT_MS, () => finish(false));
      socket.on("connect", () => finish(true));
      socket.on("error", () => finish(false));
    });
  };
}
