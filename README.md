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

## License

MIT
