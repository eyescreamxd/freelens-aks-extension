# Critic review: AKS connector spec + plan

1. **BLOCKER — macOS unix socket path exceeds sun_path limit.**
   Location: plan Global Constraints (Endpoint), Task 6/10; spec 6.5.
   Claim: endpoint `<getExtensionFileFolder()>/run/helper.sock` on POSIX.
   Evidence: `getExtensionFileFolder()` = `<userData>/extension_data/<sha256 hex, 64 chars>` (packages/core/src/extensions/extension-loader/file-system-provisioner-store/ensure-hashed-directory-for-extension.injectable.ts:29-33, get-hash.injectable.ts:11, directory-for-extension-data.injectable.ts:18). On macOS: `/Users/<u>/Library/Application Support/Freelens/extension_data/<64hex>/run/helper.sock` is ~130+ bytes; macOS sun_path is 104 bytes, so `listen()` fails. The Task 6 test uses a short tmp dir and will not catch it; the live check happens only in Task 12.
   Fix: keep the socket in a short private directory, e.g. `mkdtemp(join(os.tmpdir(), "flaks-"))` with 0700, or `$TMPDIR/flaks-<uid>/<8hex>.sock`. Store the path in ExtensionStore the same way as the Windows pipe id. Check that the directory's owner and mode are as expected before use. Add a test that rejects paths over 100 bytes.

2. **MAJOR — An "unavailable" cluster cannot be shown as disabled. The host overrides `status.enabled` and `phase`.**
   Location: spec 6.3 ("кластер виден, но отключён"), plan Task 9 catalog test (`status.phase="disconnected"`, `enabled=false`, no file).
   Evidence: `ClusterManager.updateEntityStatus` sets `entity.status.enabled = true` unconditionally and recomputes the Lens-specific phases (packages/core/src/main/cluster/manager.ts:124-172). `syncClustersFromCatalog` adds a `Cluster` for every KubernetesCluster entity with `entity.spec.kubeconfigPath` (manager.ts:176-187). With no file behind that path, Connect fails with a raw ENOENT/kubeconfig error. The test stub of `KubernetesCluster` hides this.
   Fix: do not put unavailable clusters into the catalog; list them in Preferences instead. Alternatively, write a normal exec kubeconfig whose helper returns the explicit reason on stderr. A custom non-Lens phase string survives only while the cluster is disconnected. Drop `enabled=false` from the test, because it asserts behavior the host does not keep.

3. **MAJOR — The MSAL cache chunk size is counted in UTF-16 characters but the limit is in UTF-8 bytes.**
   Location: plan Task 5 (`CHUNK_SIZE = 60_000` "for ASCII-JSON").
   Evidence: C5 limits a value to 64 KiB in UTF-8 (docs/extensions/api.md, Credentials "Small values"). The MSAL cache JSON includes `name`/`username` claims and tenant display names. These are not ASCII-escaped and can be Cyrillic, which takes 2 bytes per character. A 60 000-char chunk can then exceed 65 536 bytes, `set` rejects with a TypeError, and the session is lost.
   Fix: split by UTF-8 byte length (Buffer/TextEncoder), cut on character boundaries. Add a test with a non-ASCII cache of 150 000 chars.

4. **MAJOR — Concurrent MSAL cache writes can corrupt the chunked cache.**
   Location: plan Task 5/7; spec 6.2.
   Evidence: discovery runs `getToken` per tenant with concurrency 4, and the broker can call it at the same time. Every `afterCacheAccess` with `cacheHasChanged` calls `writeMsalCache`, which takes several async `set`/`delete` calls (chunks, then count, then deleting the tail). Two writes that interleave leave a count from one and chunks from the other, and the cache no longer deserializes. A crash mid-write leaves the same mix.
   Fix: serialize every cache read and write through a single async mutex in SecretStore. Write a generation-tagged set (e.g. `msal.cache.<gen>.<i>`, then switch `msal.cache.meta`) and delete the old generation afterwards. Test two overlapping writes.

5. **MAJOR — Interface gap: the cluster list is never persisted, and the renderer has no source of per-cluster data.**
   Location: plan Task 9 `AksStoreModel`, Task 10 step 5 ("catalog.apply с последним списком из store"), Task 11 azure-settings.
   Evidence: `AksStoreModel` has no `clusters` field. `IPC`/`AksStatus` carry only accounts, with no channel for an `AksCluster`. The Azure tab needs `accountIds`, `fqdn`/`privateFqdn`, `localAccountsDisabled`, version and power state, and the renderer cannot derive these from labels. On startup no entities exist until the network refresh finishes, so Review Focus 2 (auto-reconnect before refresh) also depends on the persisted list.
   Fix: add `clusters: Record<key, AksCluster>` (non-secret) to AksStore, or add an IPC `getCluster(key)` plus a broadcast. State which one in Tasks 9–11.

6. **MAJOR — Switching to the private/public server does not fetch the missing endpoint.**
   Location: plan Task 10 `setOverrides` → only `catalog.apply`; Task 9 discovery stores only `endpoints.<selected kind>`.
   Evidence: discovery calls `listUserCredential` once for `selectServerKind`, and the test stores `endpoints.public`. When the override is set to `private`, `clusterInfo.endpoints.private` is missing and the cluster becomes "unavailable" (finding 2).
   Fix: on a server override, call `refreshClusterConfig` for that kind when it is missing. Better: make one credential call, take the CA from it, and build both servers from the ARM `fqdn`/`privateFQDN` (`https://<fqdn>:443`). This removes the per-kind calls entirely.

7. **MAJOR — The helper path in the kubeconfig points into a versioned install directory.**
   Location: plan Task 10 step 2 (`join(import.meta.dirname, "helper.js")`), spec 6.4.
   Evidence: tarball installs land in `<userData>/extensions/<name>/<version>-<digest8>/` (docs/extensions/api.md, "Delivery"). client-go reads the exec command once, when the proxy starts. After an extension upgrade the old directory goes away. The next Entra token refresh (~1 h) then fails to exec the helper on already-connected clusters, until the user reconnects.
   Fix: at activation, copy `helper.js` atomically into a stable path under `getExtensionFileFolder()` (or the short runtime dir) and reference that path. Alternatively, keep the previous helper until restart.

8. **MAJOR — The spec claims "no automatic reset on 401", but client-go re-runs the exec plugin on 401. The spec also contradicts itself.**
   Location: spec 6.5 vs spec 7 ("брокер (кэш admin, сброс после 401)"); plan Global Constraints / Task 8.
   Evidence: the client-go exec authenticator calls `maybeRefreshCreds` when a response is 401 (plugin/pkg/client/auth/exec). For a cached admin cert that was rotated (`az aks rotate-certs`), the helper therefore returns the same dead cert on every retry, and the cluster stays broken until a manual reset. The spec's section 7 test cannot be written against the section 6.5 design.
   Fix: decide the behavior explicitly. One option: the broker refetches admin creds when the cache is older than N hours. Another: a call for an unexpired cached credential that arrives within T after the last hand-out is treated as a 401 signal, so drop the cache and call ARM. Align spec section 7 and Task 8 tests with that decision.

9. **MAJOR (security/robustness) — A stable Windows pipe name can be squatted, and the plan treats EADDRINUSE as "won't happen".**
   Location: spec 6.5 (stable endpoint), plan Task 10 step 3/5.
   Evidence: named pipes are machine-global. The name sits in a plain ExtensionStore and is reused across restarts. Any process, including another user's session on RDS, can create `\\.\pipe\freelens-aks-<id>` first. The helper then sends the nonce to the squatter and accepts whatever "credential" comes back, and the real server fails with EADDRINUSE. Node cannot set FILE_FLAG_FIRST_PIPE_INSTANCE or a custom DACL.
   Fix:
   - On EADDRINUSE, generate a new pipe id and rewrite every kubeconfig.
   - Authenticate the server to the helper. Example: the helper sends a random challenge, and the server answers with HMAC(nonce, challenge) before the helper sends anything derived from the nonce. The request is then HMAC-signed instead of carrying the raw nonce.
   - Test the EADDRINUSE path.

10. **MINOR — The helper inherits the user's `NODE_OPTIONS`.**
    Location: spec 6.4 exec env; plan Task 4.
    Evidence: the proxy env is `{...process.env}` (packages/core/src/main/cluster/freelens-k8s-proxy-manager.injectable.ts:69-72). On macOS this includes the synced login-shell env. Freelens does not set fuses (no fuse config in the repo), so Electron-as-node honors `NODE_OPTIONS` (e.g. `--require`, `--inspect`), and the helper can break or be altered.
    Fix: add `NODE_OPTIONS: ""` (and `ELECTRON_NO_ATTACH_CONSOLE=1` on win32) to the exec env. Have self-test spawn with a realistic env, `{...process.env}` plus the exec env rather than only `ELECTRON_RUN_AS_NODE`. A minimal env on Windows also lacks `SystemRoot`, so the self-test can fail where the real call would pass.

11. **MINOR — Activation fails hard when Credentials are unavailable.**
    Location: plan Task 10 step 3 (`getOrCreateNonce` before the server starts).
    Evidence: C5 says every method rejects when `isAvailable()` is false (api.md, Credentials "Failure mode"). The activation path then throws instead of showing the "storage unavailable" UI.
    Fix: guard steps 3–5 with `isAvailable()`, still register IPC/status, and report `storage: "unavailable"`.

12. **MINOR — The context name is unspecified in `buildExecKubeconfig`.**
    Location: plan Task 4 vs Task 9.
    Evidence: Task 9 asserts `spec.kubeconfigContext === key`. Task 4's signature `buildExecKubeconfig(name, clusterKey, …)` does not say whether the context, cluster and user names are `key` or `name`, and its test does not assert it. If they differ, the host reports "No valid context object" (packages/core/src/common/kube-helpers.ts `validateKubeConfig`).
    Fix: fix the context name to `clusterKey` in Task 4 and add an assertion for it.

13. **MINOR — The spec's statement about the az default for FQDN is inaccurate.**
    Location: spec 6.4 "как у `az aks get-credentials` по умолчанию — публичный FQDN".
    Evidence: for private clusters, `az aks get-credentials` defaults to the private FQDN, and `--public-fqdn` opts into the public one. The chosen default may still be fine: the public FQDN of a private cluster resolves to the private IP.
    Fix: correct the rationale and keep the chosen default explicit, with a test.

14. **MINOR — The Entra `expiresOn` can be null.**
    Location: plan Task 8.
    Evidence: msal-node `AuthenticationResult.expiresOn` is typed `Date | null`.
    Fix: when it is null, omit `expirationTimestamp`, or use now+5 min to force a refresh. Add a test for it.
