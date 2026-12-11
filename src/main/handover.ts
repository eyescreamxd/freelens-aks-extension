import { createHash } from "node:crypto";

/**
 * Freelens 2.0.0 can run two instances of this extension in main at once. Reinstalling or upgrading it while it runs
 * re-enables the superseded build for a moment (the renderer enables the extension before main has swapped the build),
 * and the loader then loads the new build without waiting for the old instance to be torn down, or without tearing it
 * down at all when it is removed while still activating. Both instances answer on the same IPC channels, which the
 * host names per extension, not per instance. This module lets the newest instance take over from the previous one:
 * the new instance reads and writes nothing until the previous one has stopped or ran out of time to.
 */

/** The instance that serves the extension's channels, as the next instance sees it. */
export interface Occupant {
  /** Stops serving at once and settles once what it ran has stopped; idempotent. */
  stop(): Promise<void>;
  /** Closes its writes to the store and the secrets, which the next instance now owns; idempotent. */
  seal(): void;
  /** Undefined until the host calls `onDeactivate`; then settles once `onDeactivate` has returned. */
  readonly deactivation: Promise<void> | undefined;
  /**
   * The uninstall wipe this instance runs, if any. It deletes the secrets one by one and removes the credentials file;
   * the next instance waits for it, or the wipe's writes would interleave with its own on the same store and file.
   */
  wiping?(): Promise<void> | undefined;
}

export interface Takeover {
  /**
   * Whether the previous instance's channels may be removed now: it is not serving, and the host will never remove
   * them itself, either because it never deactivated that instance or because its `onDeactivate` already returned.
   */
  mayRelease(): boolean;
}

/** On `globalThis`: every copy of the bundle (each build, each reload) has its own module state. */
const SLOT_KEY = Symbol.for("freelens-aks-extension.mainOccupant");
const slots = globalThis as unknown as Record<symbol, Occupant | undefined>;

/** Clears the slot; for tests. */
export function clearOccupant(): void {
  slots[SLOT_KEY] = undefined;
}

/** Settles when `work` settles or after `ms`, whichever comes first. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Makes `next` the occupant and settles once the previous occupant has stopped, or after `stopMs`. One the host has
 * not deactivated is stopped here: the host lost it, and nothing else will; its channels may be released at once. One
 * the host is deactivating stops on its own and is waited for; its channels are released once its `onDeactivate` has
 * returned, which is when the host removes them.
 */
export async function takeOver(next: Occupant, stopMs: number): Promise<Takeover> {
  const previous = slots[SLOT_KEY];
  slots[SLOT_KEY] = next;
  if (previous === undefined || previous === next) return { mayRelease: () => false };
  const deactivation = previous.deactivation;
  // A wipe already running goes on to its end: the new activation has moved the epoch, so none starts after this.
  const wiping = previous.wiping?.();
  if (wiping !== undefined) await settleWithin(wiping, stopMs);
  if (deactivation === undefined) {
    await settleWithin(previous.stop(), stopMs);
    // Also when its stop ran out of time: nothing it still runs may write after this one starts reading.
    previous.seal();
    return { mayRelease: () => true };
  }
  let returned = false;
  // A macrotask later: the host runs the instance's disposers right after `onDeactivate` returns.
  void deactivation.then(() => setTimeout(() => (returned = true), 0));
  await settleWithin(deactivation, stopMs);
  previous.seal();
  return { mayRelease: () => returned };
}

/** Whether `occupant` is still the one serving. */
export function isOccupant(occupant: Occupant): boolean {
  return slots[SLOT_KEY] === occupant;
}

/**
 * The channel name the host registers `Main.Ipc.handle(channel)` under: `extensions@<sha256(extension id)>:<channel>`
 * (Freelens 2.0.0, `extensions/ipc/ipc-registrar.ts` and `extensions/ipc/ipc-main.ts`).
 */
export function hostChannel(extensionId: string, channel: string): string {
  return `extensions@${createHash("sha256").update(extensionId).digest("hex")}:${channel}`;
}

/**
 * Removes the handler a previous instance left on `name`, when that is where it is: a probe registration fails exactly
 * when the channel is taken under that name. False when it is not, which means the host names its channels otherwise
 * and the channel cannot be released; the probe is removed again.
 */
export function releaseChannel(
  name: string,
  ipc: { handle(name: string, handler: () => undefined): void; removeHandler(name: string): void },
): boolean {
  try {
    ipc.handle(name, () => undefined);
  } catch {
    // Taken under the name we computed: the host's naming matches. Release it.
    ipc.removeHandler(name);
    return true;
  }
  // Not registered under that name, yet the host refused the channel: its naming changed.
  ipc.removeHandler(name);
  return false;
}

export type ChannelHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

export interface ClaimDeps {
  /** Registers a handler; throws when the channel already has one. */
  handle: (channel: string, handler: ChannelHandler) => void;
  /** Removes a previous instance's handler when that is safe; true when it did. */
  release?: (channel: string) => boolean;
  isActive: () => boolean;
  deadlineMs: number;
  stepMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** No channel could be claimed in time: a previous instance still holds it. */
export class ChannelsBusyError extends Error {
  constructor(channel: string, cause: unknown) {
    super(
      `the IPC channel ${channel} is still held by a previous instance: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** Thrown when the instance was deactivated while claiming, so the rest of a late setup does not run. */
export class DeactivatedError extends Error {
  constructor() {
    super("Deactivated during activation");
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Registers every channel, retrying one that is still taken until the previous instance lets it go or `deadlineMs`
 * passes. A channel already claimed is not registered again. Registers synchronously when nothing is taken.
 */
export async function claimChannels(entries: Array<[string, ChannelHandler]>, deps: ClaimDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = now() + deps.deadlineMs;
  for (const [channel, handler] of entries) {
    let released = false;
    for (;;) {
      if (!deps.isActive()) throw new DeactivatedError();
      try {
        deps.handle(channel, handler);
        break;
      } catch (error) {
        if (!released && deps.release?.(channel)) {
          released = true;
          continue;
        }
        if (now() >= deadline) throw new ChannelsBusyError(channel, error);
        await sleep(deps.stepMs);
        released = false;
      }
    }
  }
}

/**
 * A view of `target` whose `writers` do nothing once `isOpen` turns false: a late step of an instance that was taken
 * over, or that outlived its drain, must not write state the next instance now owns. Everything else reads through.
 */
export function gateWrites<T extends object>(
  target: T,
  isOpen: () => boolean,
  writers: ReadonlyArray<keyof T>,
  /**
   * What a closed writer returns, given its name: a resolved promise for an async one, which callers await or chain,
   * or a rejected one where a caller must not take the dropped write for done.
   */
  closed: (writer: keyof T) => unknown = () => undefined,
): T {
  return new Proxy(target, {
    get(obj, prop) {
      // The target as receiver: decorated accessors keep their values in private fields of the target.
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      if (writers.includes(prop as keyof T)) {
        return (...args: unknown[]) => (isOpen() ? value.apply(obj, args) : closed(prop as keyof T));
      }
      return value.bind(obj);
    },
  });
}
