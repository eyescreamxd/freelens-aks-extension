import { lstat, readdir, rmdir } from "node:fs/promises";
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

const ENDPOINT_DIR = /^flaks-[0-9a-f]{16}$/;

/**
 * Removes the socket folders that earlier endpoints left in `base` (one per endpoint ID a reinstall or a conflict
 * replaced). Only a real folder of the current user with an endpoint's name goes, never `keep`, and `rmdir` removes
 * only an empty one, so a folder with a live socket stays. Best effort: nothing here fails the activation.
 */
export async function sweepStaleEndpointDirs(base: string, keep: string, uid: number | undefined): Promise<void> {
  if (uid === undefined) return;
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(base, name);
    if (!ENDPOINT_DIR.test(name) || dir === keep) continue;
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid) continue;
      await rmdir(dir);
    } catch {
      // In use, not empty, or gone meanwhile: left as it is.
    }
  }
}
