# freelens-aks-extension

A [Freelens](https://freelens.app) extension that signs in to Azure with Entra ID, lists AKS
clusters in the catalog and connects to them through a kubeconfig exec plugin.

The design is in `docs/superpowers/specs/2026-11-16-aks-connector-design.md`.

## Requirements

- Freelens >= 2.0.0
- Node.js >= 24 (see `.nvmrc`), pnpm 12.x

## Build

```sh
pnpm install
pnpm build
```

The build writes three bundles to `dist/`: `main.js`, `renderer.js` (with `renderer.css`) and
`helper.mjs`, the plain-Node entry the kubeconfig exec plugin runs.

## Install in Freelens

Open Extensions (`ctrl`+`shift`+`E` or `cmd`+`shift`+`E`), enter the path to this directory
(the one with `package.json`) and press Install. Freelens runs the extension from `dist/` and
lists it as unverified.

## Settings

Preferences has the client ID and the Azure accounts. The number of parallel credential calls
of a refresh has no field there: it is the `concurrency` value of the extension's store
(`aks-connector-store`), 4 by default. Freelens reads it at activation and clamps it to 1–16;
anything that is not a number counts as 4.

## Catalog

Catalog → Clusters gets Tenant, Subscription and Resource group columns, which sort and search,
for the AKS clusters; other clusters leave them empty. Above the table, the Azure block lists the
clusters by tenant and subscription with their status and a Connect button. Detailed adds the
Kubernetes version, region, power state, sign-in mode and resource group; the view and whether the
block is collapsed are kept in the extension's store. Connect in the Azure block navigates to the
cluster directly, so `onBeforeRun` hooks of other extensions do not run from it; opening the row in
the table runs them.

## Development loop

```sh
pnpm dev
```

Watches all three entries and rebuilds on change. Reload the extension from Freelens after a
rebuild.

## Check the code

```sh
pnpm type:check
pnpm test
pnpm biome:check
pnpm knip:check
```

## Make targets

The `Makefile` wraps the same scripts (GNU make; it uses `mise exec` when mise is installed).
`make help` lists the targets:

```sh
make setup         # mise install, corepack, pnpm install --frozen-lockfile
make build         # build dist/
make test          # unit tests
make verify        # build, test, type check, Biome and knip — what CI runs
make pack          # installable tarball
make secrets-scan  # acceptance: no secret material in the Freelens data folder
```

`make secrets-scan` scans the Freelens data folder of the current OS. Set `SCAN_DIRS` to scan
other folders.

## License

MIT
