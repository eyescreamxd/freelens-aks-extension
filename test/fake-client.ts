import { vi } from "vitest";

import type { IpcResult } from "../src/common/ipc";
import type { AksClient } from "../src/renderer/client";

/**
 * An `AksClient` with no host behind it. `invoke` answers from `replies` by channel (default `{ ok: true }`);
 * `emit` plays a broadcast to the listeners the component registered.
 */
export function fakeClient(replies: Record<string, IpcResult<unknown>> = {}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const dispose = vi.fn();
  const client: AksClient = {
    invoke: vi.fn(async (channel: string) => replies[channel] ?? { ok: true, value: undefined }) as AksClient["invoke"],
    listen: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
      return () => {
        dispose();
        set.delete(listener);
      };
    }),
  };
  return {
    client,
    dispose,
    emit: (channel: string, ...args: unknown[]) => {
      for (const listener of listeners.get(channel) ?? []) listener(...args);
    },
    listenerCount: (channel: string) => listeners.get(channel)?.size ?? 0,
  };
}
