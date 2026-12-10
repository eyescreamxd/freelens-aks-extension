// Minimal stub of `@freelensapp/extensions` for unit tests.
//
// The published package is a shim that reads `Common`, `Main` and `Renderer`
// off `globalThis.FreelensExtensionApi`, which the Freelens host sets before it
// loads an extension. A Vitest process has no host, so importing the real
// package throws. `vitest.config.ts` aliases the import to this file instead.
// The package ships no mocks of its own to use in its place.
//
// Only the surface the tests exercise is stubbed here, and only at runtime: the
// tests are type-checked against the real declaration of the package. Extend it
// as your tests need more of the host API.
import { createHash } from "node:crypto";
import React from "react";
import { vi } from "vitest";

class LensExtensionKubeObject {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  spec?: unknown;
  status?: unknown;

  constructor(data: Record<string, unknown> = {}) {
    Object.assign(this, data);
  }

  // As the host's, from the metadata.
  getName() {
    return this.metadata?.name ?? "";
  }

  // An empty namespace is undefined, as the host's.
  getNs() {
    return this.metadata?.namespace || undefined;
  }

  // The host returns the store it registered for one of the class's
  // `crd.apiVersions`, and throws when there is none. Without a host there is
  // never one; a test that needs a store spies on `getStore` of its class.
  static getStore(): never {
    throw new Error(`Store for ${this.name} is not registered. Extension won't work correctly.`);
  }
}

// The host's store loads the saved model with `fromStore()` and saves it
// whenever `toJSON()` changes, through a `reaction`. The stub keeps nothing; a
// test that needs that behaviour sets up the reaction itself.
class ExtensionStore<M extends object> {
  constructor(_params: { configName: string; defaults: M }) {}
  static getInstanceOrCreate<S>(this: new () => S): S {
    return new this();
  }
  loadExtension(_extension: unknown) {}
}

interface KubeObjectListLayoutProps {
  store: { items: unknown[] };
  renderTableContents: (item: unknown) => React.ReactNode[];
}

// Only the part of the host's list layout where it calls back into the
// extension: it calls `renderTableContents` for every item of the store from
// its own render, a child of the page, and renders the cells.
function KubeObjectListLayout({ store, renderTableContents }: KubeObjectListLayoutProps) {
  return React.createElement(
    "div",
    null,
    store.items.map((item, index) => React.createElement("div", { key: index }, ...renderTableContents(item))),
  );
}

interface ButtonStubProps {
  label?: React.ReactNode;
  children?: React.ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}

// The host's button renders `label` or its children in a `<button>`.
function Button({ label, children, disabled, onClick }: ButtonStubProps) {
  return React.createElement("button", { type: "button", disabled, onClick }, label ?? children);
}

interface InputStubProps {
  value?: string;
  type?: string;
  placeholder?: string;
  "aria-label"?: string;
  onChange?: (value: string) => void;
}

// The host's input calls `onChange` with the value first.
function Input({ value, type, placeholder, "aria-label": ariaLabel, onChange }: InputStubProps) {
  return React.createElement("input", {
    value,
    type,
    placeholder,
    "aria-label": ariaLabel,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange?.(event.target.value),
  });
}

// The host's icon is a material icon by name; the stub shows the name.
function Icon({ material }: { material?: string }) {
  return React.createElement("i", { "data-icon": material });
}

function Spinner() {
  return React.createElement("span", { role: "progressbar" });
}

export const Renderer = {
  LensExtension: class LensExtension {
    appPreferences: unknown[] = [];
    appPreferenceTabs: unknown[] = [];
    entitySettings: unknown[] = [];
    additionalCategoryColumns: unknown[] = [];
  },
  // The host's Ipc: one instance per extension, `invoke` and `listen` are spied on by the tests that need them.
  Ipc: class Ipc {
    static createInstance() {
      return { invoke: vi.fn(async () => ({ ok: true })), listen: vi.fn(() => vi.fn()) };
    }
  },
  Component: {
    Button,
    Icon,
    Input,
    Spinner,
    KubeObjectListLayout,
    Notifications: {
      ok: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    },
  },
  // `getForGroupKind` is spied on by the tests that need a category.
  Catalog: {
    catalogCategories: {
      getForGroupKind: (_group: string, _kind: string): unknown => undefined,
    },
  },
  Navigation: {
    navigate: vi.fn(),
  },
  K8sApi: {
    LensExtensionKubeObject,
    KubeApi: class KubeApi {},
    KubeObjectStore: class KubeObjectStore {},
  },
};

// Only what the catalog code touches: the data, `getId()` and a `disconnect`
// spy. The host sets `status.phase`/`enabled` itself; the stub does not.
class KubernetesCluster {
  metadata: Record<string, unknown> & { uid: string; name: string; labels: Record<string, string> };
  spec: Record<string, unknown>;
  status: Record<string, unknown>;
  disconnect = vi.fn(async () => {});

  constructor(data: {
    metadata: KubernetesCluster["metadata"];
    spec: Record<string, unknown>;
    status: Record<string, unknown>;
  }) {
    this.metadata = data.metadata;
    this.spec = data.spec;
    this.status = data.status;
  }

  getId() {
    return this.metadata.uid;
  }
}

export const Common = {
  Catalog: {
    KubernetesCluster,
  },
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  Store: {
    ExtensionStore,
  },
};

// The main-process extension: the folder `getExtensionFileFolder()` returns is
// what the test passes to the constructor, in place of the host's installed
// extension. The catalog source calls are spies.
class MainLensExtension {
  readonly id = "freelens-aks-extension";
  readonly storeName = "freelens-aks-extension";
  addCatalogSource = vi.fn();
  removeCatalogSource = vi.fn();
  readonly #folder: string;

  constructor(installed: { folder: string }) {
    this.#folder = installed.folder;
  }

  async getExtensionFileFolder() {
    return this.#folder;
  }
}

/**
 * The handlers registered with Electron's `ipcMain`, by channel, as the host names them. Shared through `globalThis`
 * with the tests, which mock `electron`'s `ipcMain.removeHandler` over the same map.
 */
const ipcHandlers = ((globalThis as Record<symbol, unknown>)[Symbol.for("aks-test.ipcMain")] ??= new Map()) as Map<
  string,
  { owner: unknown; handler: unknown }
>;

/** Every `Main.Ipc` broadcast, with the extension that sent it; shared with the tests through `globalThis`. */
const ipcBroadcasts = ((globalThis as Record<symbol, unknown>)[Symbol.for("aks-test.ipcBroadcasts")] ??= []) as Array<{
  owner: unknown;
  channel: string;
  args: unknown[];
}>;

export const Main = {
  LensExtension: MainLensExtension,
  // One instance per extension. `handle` registers as the host does, under `extensions@<sha256(id)>:<channel>`, and
  // throws as Electron does when the channel already has a handler.
  Ipc: class Ipc {
    static createInstance(extension: { id?: string } = {}) {
      const prefix = createHash("sha256")
        .update(extension.id ?? "")
        .digest("hex");
      return {
        handle: vi.fn((channel: string, handler: unknown) => {
          const name = `extensions@${prefix}:${channel}`;
          if (ipcHandlers.has(name)) throw new Error(`Attempted to register a second handler for '${name}'`);
          ipcHandlers.set(name, { owner: extension, handler });
        }),
        broadcast: vi.fn((channel: string, ...args: unknown[]) => {
          ipcBroadcasts.push({ owner: extension, channel, args });
        }),
      };
    }
  },
  Util: {},
  Catalog: {
    getClusterById: (_id: string): unknown => undefined,
  },
};
