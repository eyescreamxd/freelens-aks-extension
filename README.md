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

Uninstalling the extension removes what it created: the Azure accounts and every secret, the
kubeconfigs of its clusters, the exec helper and the settings in its store. Freelens gives
extensions no uninstall hook, so the extension notices that its installed copy was deleted
within a few seconds of being deactivated, and clears the data then. Disabling the extension
keeps all of it. An install from a folder, like the one above, is not deleted by Freelens on
uninstall, so it keeps the data too: sign out of every account to remove it.

## Settings

Preferences has the client ID and the Azure accounts. The number of parallel credential calls
of a refresh has no field there: it is the `concurrency` value of the extension's store
(`aks-connector-store`), 4 by default. Freelens reads it at activation and clamps it to 1–16;
anything that is not a number counts as 4.

## Catalog columns

Catalog → Clusters has two extra columns, Subscription (its name, or its ID when the name is
unknown) and Resource group, filled for the clusters of this extension and empty for the others.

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
