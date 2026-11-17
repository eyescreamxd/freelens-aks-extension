# Defender response: AKS connector spec + plan

Scorecard: 1 BLOCKER stands, 1 MAJOR stands (#5). Four are downgraded: #2, #8 and #9 to MINOR, #4 to MODERATE. The rest are MINOR or doc-only; they are real and each needs a one-line fix. Two of the critic's fixes are overbuilt and rejected: generation-tagged writes (#4) and the HMAC challenge (#9).

## 1. macOS socket path exceeds sun_path — CONCEDE (BLOCKER stands)

Evidence verified. `ensure-hashed-directory-for-extension.injectable.ts:29-33` joins `extension_data` with `sha256(...)`, which is 64 hex characters. A typical macOS path, `/Users/<u>/Library/Application Support/Freelens/extension_data/<64hex>/run/helper.sock`, is about 149 bytes. The macOS limit is 104 bytes and the Linux limit is 108.

Minimal fix: one stored id for both platforms. Rename `pipeId` to `endpointId` (16 hex), stored in AksStore.
- win32: `\\.\pipe\freelens-aks-<id>`.
- POSIX: `join(os.tmpdir(), "flaks-<id>", "s.sock")`.
  - On start, `mkdir(dir, 0o700)`. If the directory exists, `lstat` must show a real directory (not a symlink) owned by `process.getuid()` with mode `0o700`. Otherwise generate a new id and rewrite the kubeconfigs, which step 5 already does.
  - On macOS, `TMPDIR` (`/var/folders/.../T/`) is per-user and about 50 bytes.

Do NOT use `mkdtemp` per activation, as the critic suggests. It changes the path on every activation, which breaks the spec decision that the endpoint is stable across activations (spec 6.5, Review Focus 2). A deterministic path from a stored id survives hot reload, and it also survives the OS cleaning tmp: the directory is recreated under the same name.

Test: `endpointPath` throws on a POSIX path longer than 100 bytes, and a long `os.tmpdir()` stub is covered.

## 2. "Unavailable" cluster cannot be shown disabled — DOWNGRADE (MAJOR → MINOR, UX)

The evidence is right. `manager.ts:124-172` sets `status.enabled = true` on every catalog update. `syncClustersFromCatalog` (176-187) creates a `Cluster` for every entity, and `"disconnected"` is a Lens-specific phase. The consequence is cosmetic and UX-only, though: a click gives a raw kubeconfig ENOENT instead of a greyed-out entry. No secret is exposed and nothing breaks.

Smallest fix, one code path:
- Every catalog entity gets a real exec kubeconfig.
- Mode is `undefined` but endpoints exist: the normal file. The broker already rejects with "Cluster cannot be connected: no supported sign-in mode" (Task 8). The helper relays that on stderr, so the user sees an explicit reason. `isKnown` must accept these keys.
- No endpoint (Reader only, "no access to cluster config"): do not add an entity. List these clusters under the account in Preferences.
- Drop `status.phase` and `status.enabled=false` from the Task 9 test. Keep the `aks-auth: unavailable` label.

Update spec 6.3 to say "visible; connect fails with an explicit reason" instead of "visible but disabled".

## 3. MSAL chunk size counted in UTF-16 characters — CONCEDE (MINOR)

Real. The C5 limit is 64 KiB of UTF-8 (`api.md` "Small values"), and `CHUNK_SIZE` counts characters. The severity is overstated. The cache is overwhelmingly ASCII (JWTs, base64, GUIDs, timestamps), and non-ASCII comes only from `name`/`username` claims, a few dozen characters per account. Overflowing one chunk would take about 5,500 two-byte characters in it.

The fix is trivial either way:
- Option 1: `CHUNK_SIZE = 21_000` code units. That is at most 3 bytes per unit, so at most 63,000 bytes. If a chunk would end on a high surrogate, back it off by one.
- Option 2: split by `Buffer.byteLength` on code-point boundaries.

Add the non-ASCII 150k test. The critic's fix is fine.

## 4. Concurrent MSAL cache writes — CONCEDE in part (MAJOR → MODERATE); critic's fix overbuilt

The interleaving is real. msal-node awaits `afterCacheAccess` per call and has no in-process lock. Discovery (concurrency 4) and the broker can overlap. A `beforeCacheAccess` read during a write can also see a mix of count and chunks.

Minimal fix, in SecretStore and AuthService:
- (a) Read once. One process owns MSAL: the renderer never touches it. So deserialize once, at the first `beforeCacheAccess`, and make later calls no-ops.
- (b) Serialize writes through a promise chain, about 5 lines. The last write wins.
- (c) Write order: chunks, then `count`, then delete the tail.
- (d) An unreadable cache (JSON parse fails) counts as empty, which means "sign in again". Never throw on it.

Test: two overlapping `writeMsalCache` calls leave a cache that reads back equal to the last call's value.

Reject generation tagging. It covers only a crash mid-write. With (d), a crash costs at most one re-sign-in, with no secret on disk and no corruption that persists. YAGNI.

## 5. Cluster list not persisted; renderer has no per-cluster data — CONCEDE (MAJOR stands)

Verified:
- `AksStoreModel` (Task 9) has no clusters.
- Task 10 step 5 says "catalog.apply с последним списком из store", which does not exist.
- `broker.getCluster` and `isKnown` would be empty after a restart until the network refresh finishes. That breaks Review Focus 2: auto-reconnect before the refresh gets "unknown cluster".
- The Azure tab needs `accountIds`, the FQDNs, `localAccountsDisabled` and the version. None of these are in the labels.

Minimal fix: add `clusters: Record<string, AksCluster>` to `AksStoreModel` (non-secret metadata) and write it after every `refresh()`. Then:
- activation step 5, `broker.getCluster`, `isKnown` and `catalog.find` all read it;
- the renderer reads the same `AksStore`, because `ExtensionStore` persistent storage syncs between processes (`base-extension-store.ts`, `loadAndStartSyncing`).

No new IPC channel is needed. Record this in Tasks 9 to 11.

## 6. Switching to private/public does not fetch the missing endpoint — CONCEDE (MAJOR → MINOR)

Real. `setOverrides` runs only `catalog.apply`, and discovery stores only `endpoints[selectServerKind]`. The gap affects only clusters that have both FQDNs and a manual override.

Smallest fix, consistent with the spec ("credential call only on discovery or explicit action"):
- In the `setOverrides` handler, when `override.server` is set and `clusterInfo.endpoints[kind]` is missing, call `discovery.refreshClusterConfig(c, kind)` before `apply`.
- `refreshClusterConfig` takes an optional `kind`.
- Add one test.

The critic's alternative (the CA from one call, servers from ARM `fqdn`/`privateFQDN`) is acceptable, but it changes a user decision about where the server comes from. It is not required.

## 7. Helper path inside the versioned install directory — CONCEDE (MINOR)

Verified. `activate-installed-build.injectable.ts:40-58` removes the superseded build right after the upgrade. On macOS the removal succeeds, and the live check runs there. A running proxy keeps the old `exec.command`/`args`. Entra clusters then fail at the next token refresh (about 1 h), and admin clusters fail on their next exec. Only an upgrade triggers it, and a reconnect cures it.

Minimal fix, as the critic proposes:
- At activation, copy `dist/helper.js` to `<getExtensionFileFolder()>/bin/helper.js` with temp + rename, only when the bytes differ.
- The kubeconfig and the self-test use that path.

`getExtensionFileFolder()` is keyed by the extension name in the provisioner store, so the path is stable across versions. The protocol must stay backward-compatible, which is already implied by "stable endpoint".

## 8. "No automatic reset on 401" — DOWNGRADE (MAJOR → MINOR, doc and one wiring line)

The critic is right on the facts:
- client-go's exec round tripper calls `maybeRefreshCreds` on 401 and re-runs the helper, so the spec's reasoning ("брокер не видит ответов") is inaccurate.
- Spec §7 ("сброс после 401") contradicts spec 6.5.

The claimed impact does not hold, though. The scenario given is `az aks rotate-certs`, and it rotates the cluster CA as well. The CA stored in the kubeconfig then fails TLS verification before any 401. Recovery needs "Refresh cluster config" in any case, and spec 6.5 already resets the admin cache on that action. Other 401 causes for an admin cert do not exist in practice.

Fix:
- Correct the 6.5 wording: client-go re-execs on 401, the broker cannot tell that apart from a reconnect, so there is deliberately no automatic reset.
- Change the §7 bullet to "кэш admin; сброс по resetAdmin и refreshClusterConfig".
- **Real plan gap:** the Task 10 `refreshCluster` handler does not call `broker.resetAdmin`, even though spec 6.5 requires it. Add that call and a test.

Reject the time-window heuristic: a quick disconnect and reconnect trips it. Reject age-based refetch too (YAGNI).

## 9. Windows pipe squatting — DOWNGRADE (MAJOR → MINOR); HMAC rejected

The key evidence is wrong:
- "Node cannot set FILE_FLAG_FIRST_PIPE_INSTANCE" is false. libuv `uv_pipe_bind` creates the first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE` and maps `ERROR_ACCESS_DENIED` to `EADDRINUSE`. Once our server listens, nobody can add instances.
- The default named-pipe security descriptor, which Node uses unless `readableAll`/`writableAll` is set, gives full control to the owner, SYSTEM and Administrators, and read access only to Everyone and Anonymous. Another OS user therefore cannot write a request into our real pipe. A nonce they capture is worthless to them, and same-user processes are out of scope (spec 3).
- Secrets flow only from server to helper. A squatter receives nothing secret.

The residual risk is a squat while Freelens is down: denial of service, or the squatter feeding our proxy a credential of its own. That needs another interactive user on the same machine (RDS) racing a 16-hex name. Impact is low.

Minimal fix: on `EADDRINUSE`, generate a new `endpointId`, persist it and rewrite the kubeconfigs (the existing step 5), and report it in status. Test this path.

The HMAC challenge-response protects a nonce that is already useless to the only attacker in scope. Overbuilt.

## 10. Helper inherits NODE_OPTIONS — CONCEDE (MINOR)

Verified. The proxy env is `{...process.env}` (`freelens-k8s-proxy-manager.injectable.ts:69-72`), and no fuse configuration exists in the repo.

Fix:
- Add `{ name: NODE_OPTIONS, value: "" }` to the exec env. client-go appends exec env over the inherited one.
- The self-test spawns with `{...process.env, ...execEnv}`, which also keeps `SystemRoot` on Windows.

Skip `ELECTRON_NO_ATTACH_CONSOLE` unless the Windows self-test shows a need (YAGNI).

## 11. Activation fails when Credentials are unavailable — CONCEDE (MINOR)

Verified (`api.md` C5 "Failure mode": every method rejects).

Fix as the critic proposes: guard nonce, server and catalog behind `isAvailable()`, and still register IPC and status with `storage: "unavailable"`. No sign-in is possible in that state, so no clusters exist and no server is needed.

## 12. Context name unspecified in buildExecKubeconfig — CONCEDE (trivial)

Fix the cluster, context and user names to `clusterKey`, and assert `contexts[0].name === clusterKey` and `current-context` in the Task 4 test.

## 13. az default FQDN statement inaccurate — CONCEDE (doc only)

For a private cluster, `az aks get-credentials` defaults to the private FQDN, and `--public-fqdn` opts into the public one. Keep the chosen default (public when present): over VPN it resolves to the private IP without a private DNS zone. Fix the rationale in spec 6.4. Task 2 already tests the default.

## 14. expiresOn can be null — CONCEDE (trivial)

msal-node types it as `Date | null`. Map null in `AuthService.getToken` to `now + 5 min`, which keeps `AccessToken.expiresOn: Date` and makes client-go re-exec soon. Add one test.
