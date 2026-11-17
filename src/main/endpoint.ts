import path from "node:path";
import { EndpointInUseError, endpointPath } from "./helper-server";

export interface EndpointDeps<S extends { start(): Promise<void> }> {
  platform: NodeJS.Platform;
  /** POSIX socket base directory: $XDG_RUNTIME_DIR on Linux when set, else os.tmpdir(). */
  base: string;
  uid: number | undefined;
  getId: () => string | undefined;
  setId: (id: string) => void;
  /** 8 random bytes in hex. */
  newId: () => string;
  prepareDir: (dir: string, uid: number) => Promise<"ok" | "unsafe">;
  createServer: (endpoint: string) => S;
}

export interface OpenedEndpoint<S> {
  endpoint: string;
  server: S;
  /** True when the stored id was replaced, so kubeconfigs written with the old endpoint are stale. */
  reassigned: boolean;
}

/**
 * Picks the endpoint from the stored id and starts the server on it. An unsafe POSIX directory or an endpoint in use
 * gets a new id, once each.
 */
export async function openEndpoint<S extends { start(): Promise<void> }>(
  deps: EndpointDeps<S>,
): Promise<OpenedEndpoint<S>> {
  let reassigned = false;
  let id = deps.getId();
  if (id === undefined) {
    id = deps.newId();
    deps.setId(id);
  }
  const renew = (): string => {
    const next = deps.newId();
    deps.setId(next);
    reassigned = true;
    return next;
  };

  for (let attempt = 0; ; attempt++) {
    let endpoint = endpointPath(deps.platform, deps.base, id);
    if (deps.platform !== "win32") {
      if (deps.uid === undefined) throw new Error("Cannot check the endpoint directory owner");
      if ((await deps.prepareDir(path.posix.dirname(endpoint), deps.uid)) === "unsafe") {
        id = renew();
        endpoint = endpointPath(deps.platform, deps.base, id);
        if ((await deps.prepareDir(path.posix.dirname(endpoint), deps.uid)) === "unsafe") {
          throw new Error("Endpoint directory is not safe");
        }
      }
    }
    const server = deps.createServer(endpoint);
    try {
      await server.start();
      return { endpoint, server, reassigned };
    } catch (error) {
      if (!(error instanceof EndpointInUseError) || attempt >= 1) throw error;
      id = renew();
    }
  }
}

export const ROTATION_FAILED = "Credential endpoint was reassigned but its secret could not be replaced";

/**
 * After a reassigned endpoint (an unsafe folder, a listener in the way), replaces the nonce: whatever held the old
 * endpoint may have seen requests. When that fails, the server is stopped and no endpoint is returned, so nothing is
 * served or written with the old nonce on the new endpoint.
 */
export async function rotateIfReassigned<S extends { stop(): Promise<void> }>(
  opened: OpenedEndpoint<S>,
  nonce: string,
  rotate: () => Promise<string>,
): Promise<{ server: S; endpoint: string; nonce: string } | { error: string }> {
  if (!opened.reassigned) return { server: opened.server, endpoint: opened.endpoint, nonce };
  try {
    return { server: opened.server, endpoint: opened.endpoint, nonce: await rotate() };
  } catch {
    await opened.server.stop().catch(() => undefined);
    return { error: ROTATION_FAILED };
  }
}
