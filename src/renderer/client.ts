import type { IpcResult } from "../common/ipc";

/** The renderer's view of the extension's IPC: requests and the status broadcast. Components never touch the host. */
export interface AksClient {
  /** Handlers never throw, but the transport can: a failure becomes `{ ok: false }`. */
  invoke<T = void>(channel: string, ...args: unknown[]): Promise<IpcResult<T>>;
  /** Returns a disposer. The listener gets the broadcast arguments without the event object. */
  listen(channel: string, listener: (...args: unknown[]) => void): () => void;
}

interface IpcLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  listen(channel: string, listener: (event: unknown, ...args: unknown[]) => void): () => void;
}

export function createClient(ipc: IpcLike): AksClient {
  return {
    async invoke<T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> {
      try {
        return (await ipc.invoke(channel, ...args)) as IpcResult<T>;
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    listen: (channel, listener) => ipc.listen(channel, (_event, ...args) => listener(...args)),
  };
}
