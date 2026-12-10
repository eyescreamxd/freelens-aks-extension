import { useCallback, useEffect, useRef, useState } from "react";
import { type AksStatus, IPC, type IpcResult } from "../common/ipc";

import type { AksClient } from "./client";

/** The latest status: fetched once on mount and replaced by every broadcast. Listeners are disposed on unmount. */
export function useStatus(client: AksClient): { status: AksStatus | undefined; error: string | undefined } {
  const [status, setStatus] = useState<AksStatus>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let alive = true;
    const dispose = client.listen(IPC.statusChanged, (next) => {
      if (alive) setStatus(next as AksStatus);
    });
    void client.invoke<AksStatus>(IPC.status).then((result) => {
      if (!alive) return;
      // A broadcast that landed first is newer than this answer.
      if (result.ok) setStatus((current) => current ?? result.value);
      else setError(result.error);
    });
    return () => {
      alive = false;
      dispose();
    };
  }, [client]);

  return { status, error };
}

/** Runs requests one at a time from the UI's point of view and keeps the last error message. */
export function useCall(client: AksClient): {
  call: <T = void>(channel: string, ...args: unknown[]) => Promise<IpcResult<T>>;
  busy: boolean;
  error: string | undefined;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const call = useCallback(
    async <T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> => {
      setBusy(true);
      setError(undefined);
      const result = await client.invoke<T>(channel, ...args);
      if (alive.current) {
        setBusy(false);
        if (!result.ok) setError(result.error);
      }
      return result;
    },
    [client],
  );

  return { call, busy, error };
}
