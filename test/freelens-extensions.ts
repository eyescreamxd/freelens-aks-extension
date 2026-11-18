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

interface ButtonStubProps extends Record<string, unknown> {
  label?: React.ReactNode;
  children?: React.ReactNode;
}

// The host's button renders `label` or its children in a `<button>`, and
// passes its other props (`disabled`, `onClick`, `title`, `aria-*`) to it.
function Button({ label, children, ...rest }: ButtonStubProps) {
  return React.createElement("button", { type: "button", ...rest }, label ?? children);
}

export const Renderer = {
  LensExtension: class LensExtension {
    appPreferences: unknown[] = [];
    appPreferenceTabs: unknown[] = [];
    entitySettings: unknown[] = [];
    additionalCategoryColumns: unknown[] = [];
    customCategoryViews: unknown[] = [];
  },
  // The host's Ipc: one instance per extension, `invoke` and `listen` are spied on by the tests that need them.
  Ipc: class Ipc {
    static createInstance() {
      return { invoke: vi.fn(async () => ({ ok: true })), listen: vi.fn(() => vi.fn()) };
    }
  },
  Component: {
    Button,
    KubeObjectListLayout,
    Notifications: {
      ok: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    },
  },
  // `getForGroupKind` and `getById` are spied on by the tests that need a
  // category or an entity.
  Catalog: {
    catalogCategories: {
      getForGroupKind: (_group: string, _kind: string): unknown => undefined,
    },
    catalogEntities: {
      getById: (_id: string): unknown => undefined,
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
