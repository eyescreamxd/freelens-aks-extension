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

The build writes three bundles to `dist/`: `main.js`, `renderer.js` and `helper.mjs`, the
plain-Node entry the kubeconfig exec plugin runs. The renderer has no styles of its own, so there is
no `renderer.css`.

## Install in Freelens

Open Extensions (`ctrl`+`shift`+`E` or `cmd`+`shift`+`E`), enter the path to this directory
(the one with `package.json`) and press Install. Freelens runs the extension from `dist/` and
lists it as unverified.

Uninstalling the extension removes what it created: the Azure accounts and every secret, the
kubeconfigs of its clusters, the exec helper and the settings in its store. Freelens gives
extensions no uninstall hook, so the extension clears the data itself. When it is uninstalled
while it runs, or after it was disabled in the same Freelens session, it notices within a few
seconds that its installed copy was deleted and clears the data then. When it was disabled at the
start of the session, or Freelens quit before the data was cleared, the data stays on disk until
the extension is installed again, and is cleared at the first start of the new install, before it
loads any account. To remove the data right away, enable the extension before uninstalling it.
Disabling and upgrading the extension keep the data. If Freelens reports that uninstalling failed
(on Windows, a file in use can keep the installed copy from being deleted), quit Freelens and
delete the `freelens-aks-extension` folder in the `extensions` folder of the Freelens data
folder; the data is cleared when the extension is installed again. A Freelens data folder
restored from a backup can count as a new install: sign in again after it. An install from a
folder, like the one above, is not deleted by Freelens on uninstall, so it keeps the data too:
sign out of every account to remove it.

## Settings

Preferences has the client ID, the number of parallel credential calls of a refresh (1–16, 4 by
default) and the Azure accounts. Freelens reads the client ID and the number of parallel calls at
activation, so a change takes effect after Freelens restarts. Both are kept in the extension's store
(`aks-connector-store`); a value edited there by hand that is not a GUID, or not a number, counts as
the default, and a number outside 1–16 is clamped.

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

`make secrets-scan` scans the Freelens data folder of the current OS (macOS, Linux, or Windows
under Git Bash) for keys, certificates and refresh tokens, and the extension's own files for any
token as well. It skips installed extension bundles, Chromium's caches and kubectl's discovery
caches, whose content names these patterns. Set `SCAN_DIRS` to scan other folders, and pass
`SCAN_KUBE=1` to add `~/.kube` when it holds no kubeconfig of your own with secrets.

## License

MIT
