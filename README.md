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

Download `freelens-aks-extension-<version>.tgz` from the repository's Releases page (check it
against the `.sha256` next to it), open Extensions in Freelens, enter the path to the file and
press Install. The same tarball serves macOS and Linux; Windows is not tested yet.

To install from a checkout instead, open Extensions (`ctrl`+`shift`+`E` or `cmd`+`shift`+`E`),
enter the path to this directory (the one with `package.json`) and press Install. Freelens runs
the extension from `dist/` and lists it as unverified.

To install a tarball of a checkout, run `pnpm pack:dev` (or `make pack`), which bumps the prerelease
version, builds and prints the path of the `.tgz`. Enter that path in Extensions and press Install.
Freelens copies a tarball install into its own `extensions` folder, so the extension keeps working
when this directory changes.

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

## Sign in and connect

1. Open Preferences → Azure AKS and press Add account. The system browser opens the Entra ID
   sign-in, with MFA if the tenant asks for it. An account can sign in to further tenants from the
   tenant list under it, where a tenant that needs a new sign-in is marked. A sign-in opened in the
   wrong browser can be finished by opening its link in the right one, or stopped with Cancel;
   without either, it gives up after 5 minutes. Once it was cancelled or gave up, finishing it in
   the browser adds no new account: press Add account again.
2. The extension lists every AKS cluster the account sees, in every tenant and subscription, in
   Catalog → Clusters. Refresh lists them again; the list is also refreshed when Freelens starts.
3. Connect a cluster from the catalog. The credentials are fetched at that moment, not when the
   list is built.

A cluster is connected in one of two modes, chosen from its metadata:

- **Entra ID** (Kubernetes RBAC or Azure RBAC on top of Entra ID): the default when the cluster
  uses Entra ID. The extension hands kubectl an Entra ID token for the AKS server.
- **Admin** (local accounts): used when the cluster has no Entra ID integration, or when you choose
  it. The extension fetches the cluster's admin credentials when you connect and keeps them in the
  secure storage until they expire; Reset admin credentials drops them.

The cluster's Settings → Azure tab switches the mode, the public or private API server and the
account that connects, when the cluster offers a choice. Refresh cluster config fetches the
server and CA again. The catalog labels each cluster with its tenant, subscription, resource group,
region, mode (`aks-auth`), `aks-private`, `aks-ip-restricted` and power state; `aks-auth: unavailable`
marks a cluster whose configuration the account cannot read.

### Azure roles

The account needs, on the cluster (or a scope above it):

- **Azure Kubernetes Service Cluster User Role** for a cluster with Entra ID: it lists the cluster and
  lets the extension read its server and CA (`listClusterUserCredential`). Access inside the cluster
  comes from Kubernetes RBAC bindings, or, with Azure RBAC, from a role such as **Azure Kubernetes
  Service RBAC Reader**, **Writer**, **Admin** or **Cluster Admin**.
- **Azure Kubernetes Service Cluster Admin Role** for admin mode (local accounts), the only mode of a
  cluster without Entra ID (`listClusterAdminCredential`).

A cluster whose credential calls Azure refused shows `aks-auth: unavailable`, and connecting to it
names the calls that were refused, for example `listClusterAdminCredential denied (403)`; the
Freelens log has the same line with the cluster's name. A new role assignment can take several
minutes to reach Azure Resource Manager. Every refresh asks again for such a cluster, so the role is
picked up by the next Refresh. If it still is not, sign out of the account and sign in again: that
also gets a fresh token, which Azure may need to see the new role.

The cluster's Settings → Azure tab says, for such a cluster, which calls Azure refused and which role
to ask for, and lists the cluster's recent events. Preferences → Azure AKS → Diagnostics lists the
recent events of the extension (sign-ins, refreshes, refused calls, failed requests), with buttons to
copy them and to open the Freelens log folder.

A private cluster, or one whose API server allows only some IP ranges, needs a network path to its
API server (a VPN or an allowed address). Before it hands out a credential, the extension checks for
a few seconds that the API server answers from this machine; when it does not, connecting fails
with the reason, for example that the cluster allows only some IP addresses and this machine's is
not one of them. The addresses a cluster allows are never shown or stored, only whether it has
such a list (`aks-ip-restricted` label). Behind an HTTPS proxy the check is skipped, since kubectl
reaches the server through the proxy.

## Where the files are

All paths are under the Freelens data folder (`~/Library/Application Support/Freelens` on macOS,
`~/.config/Freelens` on Linux, `%APPDATA%\Freelens` on Windows):

- `extension_data/<id>/kubeconfigs/<tenant>/<cluster>.yaml`: one kubeconfig per cluster, with the
  server, the CA and an exec entry, and no secret.
- `extension_data/<id>/bin/helper.mjs`: the exec helper the kubeconfigs run, with Freelens itself
  as Node.
- `extension-store/freelens-aks-extension/aks-connector-store.json`: the settings, the cluster list
  and each cluster's server and CA.
- `extension_data/<id>/credentials.json`: only on a Freelens without its own credentials storage;
  every value in it is encrypted with Electron safeStorage.

Tokens, refresh tokens and admin credentials are kept in the secure storage of the OS: Keychain
on macOS, DPAPI on Windows, libsecret or KWallet on Linux. The helper talks to the extension over
a local socket (`flaks-<id>/s.sock` in the temporary folder, or `$XDG_RUNTIME_DIR` on Linux) or a
named pipe on Windows.

## Security

- No secret is written to disk in plain text: the kubeconfigs carry only an exec entry, and the
  helper gets each credential from the running extension when kubectl asks for it.
- The helper and the extension prove to each other that they know the cluster's key before any
  credential is sent, so another process on the machine cannot pose as either of them. The
  socket's folder must belong to the current user and allow only that user.
- The kubeconfigs work only while Freelens runs. A `kubectl` outside Freelens cannot use them;
  the terminal inside Freelens can.
- The extension only reads from Azure: it lists tenants, subscriptions and clusters and fetches
  cluster credentials. It changes nothing.

The design, with the full threat model, is in
`docs/superpowers/specs/2026-11-16-aks-connector-design.md`.

### Client ID

By default the extension signs in with the public client ID of Azure CLI,
`04b07795-8ddb-461a-bbee-02f9e1bf7b46`, so no app registration or admin consent is needed. This
has accepted risks: Microsoft does not support other apps using its client IDs and may change the
rules; the Entra ID sign-in logs show the sign-in as Microsoft Azure CLI; and a Conditional Access
policy that blocks Azure CLI blocks the extension too. Set your own public client ID in Preferences
to avoid them. Refresh tokens belong to the client ID they were issued to, so after a change an
account may ask to sign in again.

### Linux

The secure storage needs a running keyring. If Preferences says that secure storage is
unavailable, start Freelens with `--password-store=gnome-libsecret` (or `kwallet5` or `kwallet6`).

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

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up the code and send a change. Report a
vulnerability privately, as [SECURITY.md](SECURITY.md) describes.

## License

MIT
