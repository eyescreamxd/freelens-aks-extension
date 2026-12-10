# AGENTS.md

Guidance for coding agents working in this repository. Project constraints live in
`docs/superpowers/specs/2026-11-16-aks-connector-design.md`.

## Project Overview

A Freelens v2 extension that signs in to Azure with Entra ID, lists AKS clusters in the
catalog and connects to them through a kubeconfig exec plugin. It started as a copy of
[freelens-example-extension](https://github.com/freelensapp/freelens-example-extension),
whose tooling it keeps.

- **Language**: TypeScript 7.x
- **Runtime**: Freelens >= 2.0.0 (extension API v2), Node.js >= 24
- **Toolchain**: Node.js 24.x, yq and cosign (`mise.toml` with `mise.lock`; Node also in `.nvmrc`)
- **Package manager**: pnpm 12.x (`packageManager`)
- **License**: MIT

Three bundles are built into `dist/`, one per Vite run:

- `main.js` runs in the Freelens main process (`src/main/`).
- `renderer.js` and `renderer.css` run in the cluster/catalog UI (`src/renderer/`). No Node or Electron.
- `helper.mjs` is plain Node, run with `ELECTRON_RUN_AS_NODE=1` by the kubeconfig exec plugin
  (`src/helper/`). It must not import `@freelensapp/extensions`, React or Electron.

`src/common/` is code shared by main and renderer; each bundle carries its own copy.

## Common Commands

```bash
pnpm install
pnpm type:check           # sources (main, renderer, helper), tests, tooling, environments
pnpm test                 # vitest
pnpm biome:check          # lint and format (biome:fix to apply)
pnpm knip:check           # unused files and dependencies
pnpm build                # three Vite runs: renderer, main, helper; only the first empties dist/
pnpm dev                  # all three in watch mode, for a directory install in Freelens
pnpm pack:dev             # prerelease bump, build and .tgz for install in Freelens
```

## Architecture

```text
src/main/index.ts          # Main.LensExtension
src/renderer/index.tsx     # Renderer.LensExtension
src/helper/main.ts         # exec helper bundle entry (runHelper lives in index.ts)
test/freelens-extensions.ts # runtime stub of @freelensapp/extensions for Vitest
environment-tests/         # probes for the per-environment type-check programs
build/                     # Vite plugins: host modules, standard decorators, CSS module declarations
```

## Rules That Fail Silently

Each of these compiles when it is broken, and breaks the extension at runtime
or not visibly at all. The sections named in parentheses explain the
mechanism; this is the list to check a change against.

- **The host's React and mobx, one copy each.** Import `react`, `react-dom`,
  `mobx` and `mobx-react` by their bare module ids. A second React throws
  `invalid hook call`; a second mobx throws nothing, and the host never reacts
  to its observables. The build fails on the ways a second copy gets in
  ("Modules provided by the host").
- **Standard decorators.** An observable field is `@observable accessor`, and
  the class does not call `makeObservable(this)`. Without `accessor` the
  production build of mobx leaves the field unobservable; a unit test that
  imports the class fails ("Decorators").
- **No Node or Electron in renderer and common code.** They are `undefined` in
  the renderer. The build fails on an import, `pnpm type:check` on a global
  ("Process-specific settings").
- **One CSS asset, `dist/renderer.css`.** Any other name, or a second asset,
  leaves the extension unstyled. Nothing checks it; look at `dist/` after a
  change to the CSS setup ("CSS").
- **One tsconfig per environment.** Each program has only its runtime's `lib`
  and `types`, and no declaration may load Node into the renderer or the DOM
  into main; otherwise a wrong API type-checks and is `undefined` at runtime.
  The environment tests fail on a leak ("TypeScript").
- **No instance method on a KubeObject subclass.** The objects from the host
  do not have it, and the call throws. Nothing checks it
  ("CRD KubeObject Pattern").
- **A component that chooses the version through `getStore()` is an
  `observer`.** The host registers a CRD's APIs after the cluster frame has
  loaded the CRDs; a component that is not an `observer` and rendered before
  then shows the kind as not installed until the user navigates away and back.
  Only a test whose `getStore` reads an observable shows it
  ("CRD KubeObject Pattern").
- **`this.props` of an `@observer` class component only in its `render()`.**
  Under mobx-react 10 they are not observable. A `@computed` getter that reads
  them, or a method the host calls from its own derivations (`getItems` and
  `customizeHeader` of `KubeObjectListLayout`), throws
  `[mobx-react] Cannot read "X.props" in a reactive context` when the page
  renders, and the host shows its "App crash" page. The type check, the build
  and unit tests in a Node environment pass. Read the values in `render()` and
  hand them to the callback, or make the component a function component
  ("MobX 7 and mobx-react 10 (standard decorators only)" in Freelens's
  `migrating-from-v1.md`).
- **A memo over a store's items is keyed on something that changes with
  them.** The host keeps one observable array per store and updates it in
  place, with `replace` and `splice`, so `store.items` stays the same array
  while the objects in it change. A `useMemo` keyed on it, or on a prop that
  holds it, is computed once, and an open view keeps the objects it was opened
  with. An `observer` that reads the items while it renders follows them; a
  memo needs a key such as the ids and `resourceVersion`s of the objects. It
  shows only on a cluster whose objects change while the view is open.
- **An effect creates what its cleanup aborts or releases.** Freelens dev
  renders in `React.StrictMode`, which runs an effect, cleans it up and runs
  it again on the same instance. An `AbortController` kept in a `useRef` is
  aborted by the first cleanup, and every request of the second run with it;
  the host takes an aborted `loadAll` for no failure, so the view shows
  nothing and logs nothing. Create the controller, and the list of watches to
  release, inside the effect. The production build has no `StrictMode`, so
  only Freelens dev shows it, and only in a view that loads stores no other
  page has loaded before it.
- **Every page, details panel and menu item inside an error boundary.** A
  `try`/`catch` around the call of a component catches only what the call
  throws, not what a child throws when React renders it or what a callback of
  `KubeObjectListLayout` throws from the host's render. Such an error replaces
  the main area with the host's error, or, from a details panel or a menu item,
  the whole cluster view with the host's crash page. Wrap `clusterPages`,
  `kubeObjectDetailItems` and `kubeObjectMenuItems` registrations in an error
  boundary component (`src/renderer/error-boundary.tsx`; it wraps the Preferences
  view and the Azure entity settings).
- **Main is the only writer of the extension store.** The host syncs the
  store between the processes as a whole model, and the last writer wins. A
  renderer write sends main the renderer's copy, which can be older than
  main's, and rolls back clusters, cluster infos and overrides that main
  stored meanwhile. The renderer asks main over IPC (`aks:set-overrides`,
  `aks:set-client-id`, `aks:set-concurrency`) and follows the synced store.
  It shows only when the renderer writes while a refresh runs.
- **A cluster page gets the extension from its registration.** The host passes
  `params` only. The type check rejects a page that requires another prop, but
  not one that declares it optional ("Renderer Components").
- **An ESM `main`, and the entries in `package.json` unchanged while
  `pnpm dev` runs.** The host refuses to reload a CommonJS main and logs why,
  and it watches only the entries it started with, so a manifest change needs
  Freelens restarted.
- **A bundled CommonJS package loads in the ESM main.** Main is built for
  Rolldown's `node` platform, which gives it a `require`, and defines
  `__dirname` and `__filename`. Without either, the package throws when
  Freelens evaluates `dist/main.js`, and the extension does not activate;
  `pnpm build` and `pnpm type:check` pass ("Process-specific settings").

Neither `pnpm build` nor `pnpm dev` runs the type check, so a Node global in
renderer code passes them; `pnpm type:check` and `type-check.yaml` catch it.

## Security

Never read, display, reference, or include the contents of the following files in any response or context, even if they are open in the editor:

- `.env`
- `.env.*`
- `.envrc`
- `.npmrc`
- `*.jks`
- `*.keystore`
- `*.p12`
- `*.pfx`
- `*.pem`
- `*.key`

The same list is git-ignored in `.gitignore` and enforced for Claude Code by
the `permissions.deny` rules in `.claude/settings.json`, which block reading
and editing these files. Change all three together. The rules are native
permissions rather than a hook on purpose: a hook runs a process in the
working tree, which may be an untrusted pull request, and an interpreter such
as `python3 -c` imports modules from that tree before the hook's own code.
