/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Builds the extension's three entry points, one per run: the renderer with
// `vite build`, the main entry with `vite build --mode main` and the kubeconfig
// exec helper with `vite build --mode helper`. The renderer runs in a browser
// page, main in Node inside Freelens and the helper in plain Node, so they
// cannot share settings, and each bundle carries its own copy of `src/common/`
// rather than a chunk another process would have to load.

import { builtinModules, isBuiltin } from "node:module";
import react from "@vitejs/plugin-react";
import { defaultServerConditions, defaultServerMainFields, defineConfig } from "vite";
import { cssModuleDeclarations } from "./build/vite-plugin-css-module-declarations.mjs";
import { hostModules } from "./build/vite-plugin-host-modules.mjs";
import { standardDecorators } from "./build/vite-plugin-standard-decorators.mjs";

const entryPoints = {
  renderer: {
    entry: "src/renderer/index.tsx",
    // First of the three runs in `build`, so it clears the output directory.
    // `dev` turns this off: in watch mode Vite empties the directory again on
    // every rebuild, which would delete the main entry.
    emptyOutDir: true,
    // Renderer code gets no guarantee of Node or Electron, so nothing is left
    // for the runtime to resolve.
    external: [],
    platform: /** @type {const} */ ("browser"),
  },
  main: {
    entry: "src/main/index.ts",
    emptyOutDir: false,
    // Node and Electron resolve their own modules at runtime.
    external: ["electron", /^electron\//, /^node:/, ...builtinModules],
    // Bundled CommonJS packages `require()` the builtins. For the browser
    // platform Rolldown turns such a call into a shim that throws in an ES
    // module, where there is no `require`; for Node it creates one with
    // `createRequire(import.meta.url)`.
    platform: /** @type {const} */ ("node"),
  },
  helper: {
    entry: "src/helper/main.ts",
    emptyOutDir: false,
    // Run with ELECTRON_RUN_AS_NODE: only Node builtins, no host and no Electron.
    external: [/^node:/, ...builtinModules],
    platform: /** @type {const} */ ("node"),
  },
};

/**
 * Fails the renderer build on an import of Node or Electron. Vite would replace
 * a builtin with an empty module and only warn, so the import would be
 * `undefined` when the extension runs.
 *
 * @type {import("vite").Plugin}
 */
const noNodeInRenderer = {
  name: "no-node-in-renderer",
  enforce: "pre",
  resolveId(source, importer) {
    if (isBuiltin(source) || source === "electron" || source.startsWith("electron/")) {
      this.error(`"${source}" is imported by ${importer}, but renderer code gets no Node or Electron`);
    }
    return null;
  },
};

/**
 * Fails the helper build on an import of the host API, React, mobx or Electron. The helper runs as plain Node from a
 * kubeconfig exec plugin, where none of them exist.
 *
 * @type {import("vite").Plugin}
 */
const noHostInHelper = {
  name: "no-host-in-helper",
  enforce: "pre",
  resolveId(source, importer) {
    if (/^(@freelensapp\/|react(\/|$)|react-dom(\/|$)|mobx|electron(\/|$))/.test(source)) {
      this.error(`"${source}" is imported by ${importer}, but the helper runs as plain Node without the host`);
    }
    return null;
  },
};

export default defineConfig(({ mode }) => {
  const name = mode === "main" || mode === "helper" ? mode : "renderer";
  const entryPoint = entryPoints[name];

  return {
    plugins: [
      // Oxc, which transpiles TypeScript for Vite, passes standard decorators
      // through unlowered, and neither Node nor Chromium runs them yet.
      standardDecorators(),
      // The helper is plain Node and has no host modules or React.
      ...(name === "helper" ? [noHostInHelper] : [hostModules(name)]),
      // JSX with the automatic runtime, so it imports `react/jsx-runtime`.
      ...(name === "helper" ? [] : [react()]),
      // The committed `*.module.d.scss.ts` declarations of the CSS modules.
      ...(name === "renderer" ? [noNodeInRenderer, cssModuleDeclarations()] : []),
    ],
    css: {
      modules: {
        localsConvention: "camelCaseOnly",
      },
    },
    ...(name === "renderer"
      ? {
          // Library mode leaves `process.env.NODE_ENV` for a consumer's
          // bundler to replace, but the bundle is loaded as it is, by a page
          // with no `process`.
          define: { "process.env.NODE_ENV": JSON.stringify("production") },
        }
      : {
          // Main runs in Node: pick the Node builds of bundled packages, not
          // their browser builds.
          resolve: { conditions: [...defaultServerConditions], mainFields: [...defaultServerMainFields] },
          // A bundled CommonJS package reads `__dirname` and `__filename`,
          // which Node passes to a CommonJS module and an ES module does not
          // have; Rolldown leaves them as they are.
          define: { __dirname: "import.meta.dirname", __filename: "import.meta.filename" },
        }),
    build: {
      target: "esnext",
      minify: false,
      sourcemap: true,
      emptyOutDir: entryPoint.emptyOutDir,
      lib: {
        entry: entryPoint.entry,
        formats: ["es"],
        // The helper is `.mjs`: Node runs it as ESM from the extension data folder, where no package.json says
        // `"type": "module"`, without module syntax detection or its warning.
        fileName: () => (name === "helper" ? "helper.mjs" : `${name}.js`),
        // The host links `<entry>.css` next to the renderer entry. Library
        // mode extracts the CSS of the whole bundle into this one file.
        cssFileName: name,
      },
      rolldownOptions: {
        external: entryPoint.external,
        platform: entryPoint.platform,
      },
    },
  };
});
