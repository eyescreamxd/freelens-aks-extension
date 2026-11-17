# Judge rulings: AKS connector spec + plan

None of the 14 rulings needs a new decision from the user. Every fix below stays within the earlier decisions.

1. **macOS socket path over the sun_path limit.** Final severity: BLOCKER. Fix: the defender's.
   - Verified in host code: `ensure-hashed-directory-for-extension.injectable.ts` puts a 64-hex hashed directory under `<userData>/extension_data`, so the path is about 150 bytes. The macOS limit is 104 bytes and the Linux limit 108 (limits from knowledge, high confidence).
   - Fix: rename `pipeId` to `endpointId` (16 hex, kept in AksStore).
     - POSIX: `join(os.tmpdir(), "flaks-<id>", "s.sock")`. On Linux, prefer `$XDG_RUNTIME_DIR` when it is set.
     - Directory check: `mkdir` with 0700, then `lstat` must show a real directory, owned by the uid, mode 0700. Otherwise generate a new id and rewrite the kubeconfigs.
     - Reject any path over 100 bytes.
     - Add a cheap watchdog: every few minutes, `lstat` the socket and listen again if it is gone. Reason: the macOS `/var/folders/.../T` cleaner and systemd-tmpfiles age-based cleanup can delete it. That cleanup behaviour is from knowledge, medium confidence.
   - Reject per-activation `mkdtemp`: it breaks the stable-endpoint decision in spec 6.5.
   - Where to change: plan Global Constraints (Endpoint), Tasks 6 and 10; spec 6.5.

2. **"Unavailable" clusters cannot be shown as disabled.** Final severity: MAJOR. Fix: my own.
   - Verified in `manager.ts:124-172`: `status.enabled = true` is set unconditionally. A custom phase survives only while the cluster is disconnected, and `"disconnected"` is itself a Lens phase.
   - Why MAJOR rather than MINOR: the Task 9 test asserts host behaviour that the host overrides. Reader-only clusters, an accepted consequence of the user's "once per cluster" decision, would show a raw ENOENT on connect.
   - Fix: every catalog entity gets a real exec kubeconfig.
     - When there is no cached endpoint, the server is `https://<ARM fqdn or privateFQDN>:443` with no CA.
     - The broker answers that cluster key with an explicit reason: "no access to cluster config" or "no supported sign-in mode". The helper prints it on stderr, and `isKnown` accepts these keys.
     - Keep the `aks-auth: unavailable` label.
     - Remove `phase` and `enabled=false` from the Task 9 test.
   - Spec 6.3 changes from "visible but disabled" to "visible; connecting fails with an explicit reason".
   - Task 12 must check live that the helper's message, not a TLS error, reaches the user. Exec runs before the request is sent; this is from knowledge, medium-high confidence.
   - The defender's alternative is rejected: moving Reader clusters out of the catalog would change the accepted UX and would need a user decision.

3. **MSAL chunk size counted in UTF-16, limit in UTF-8 bytes.** Final severity: MINOR. Fix: split by UTF-8 byte length on code-point boundaries.
   - The limit is real (api.md C5 "Small values"). `Account.name` is not ASCII-escaped by `JSON.stringify`.
   - Where to change: plan Task 5. Add a test with a 150k-character non-ASCII cache.

4. **Concurrent MSAL cache writes.** Final severity: MAJOR. Fix: the defender's (a) to (d).
   - Why MAJOR: it is likely at every startup, because multi-tenant silent refreshes run at concurrency 4 and the broker can run at the same time.
   - The defender's fix:
     - (a) deserialize once;
     - (b) serialize writes through a promise chain;
     - (c) write chunks, then count, then delete the tail;
     - (d) a cache that cannot be parsed counts as empty, never as an exception.
   - Reject generation tagging.
   - Where to change: plan Tasks 5 and 7, with an overlapping-writes test; one line in spec 6.2.

5. **Cluster list not persisted; renderer has no per-cluster data.** Final severity: MAJOR. Fix: the defender's.
   - Add `clusters: Record<key, AksCluster>` (non-secret) to `AksStoreModel` and write it after every refresh.
   - Activation step 5, `broker.getCluster`/`isKnown` and the renderer's Azure tab all read it. ExtensionStore persistent storage syncs between processes (`base-extension-store.ts` `loadAndStartSyncing`).
   - No new IPC channel is needed.
   - Where to change: plan Tasks 9, 10 and 11.

6. **Switching private/public does not fetch the missing endpoint.** Final severity: MINOR. Fix: my own.
   - The defender's fix adds an extra `listClusterUserCredential` trigger, which strains the "once per cluster" decision. Mine needs no extra call.
   - Keep the server and CA from the single credential call.
   - Derive the other kind's server from the ARM `fqdn`/`privateFQDN` as `https://<host>:443` with the same CA. Both FQDNs are SANs of the same cluster CA (from knowledge, medium-high confidence).
   - When ARM lacks that FQDN, the switch is unavailable in the Azure tab.
   - Where to change: plan Tasks 9 and 10 (`setOverrides`), with a test; spec 6.4.

7. **Helper path inside the versioned install directory.** Final severity: MINOR. Fix: as both agreed.
   - Verified: `activate-installed-build.injectable.ts` removes the superseded build immediately.
   - At activation, copy `helper.js` to `<getExtensionFileFolder()>/bin/helper.js` (temp, then rename, only when the bytes differ) before rewriting the kubeconfigs. The kubeconfig and the self-test use that path.
   - Where to change: plan Task 10 step 2; spec 6.4.

8. **No automatic reset on 401.** Final severity: MINOR. Fix: the defender's.
   - client-go's exec round tripper calls `maybeRefreshCreds` on 401. This is from knowledge of `plugin/pkg/client/auth/exec`, high confidence.
   - Impact is low: `az aks rotate-certs` also rotates the CA, so TLS fails first, and recovery is "Refresh cluster config" in any case.
   - Fix:
     - Correct the wording in spec 6.5.
     - Change the spec §7 bullet to "reset via resetAdmin and refreshClusterConfig".
     - Make the Task 10 `refreshCluster` handler call `broker.resetAdmin`, with a test.
   - Reject time-window and age heuristics. See also missed item A.

9. **Windows pipe squatting.** Final severity: MINOR. Fix: the defender's.
   - The defender is right: libuv `uv_pipe_bind` creates the first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE` and maps ACCESS_DENIED to EADDRINUSE. The default DACL gives Everyone read only, so another user cannot use a captured nonce. Both from knowledge of libuv `src/win/pipe.c` and CreateNamedPipe; high confidence.
   - The residual risk is a pre-start squat by another interactive user on RDS: denial of service, or a credential the attacker controls. The server URL and CA come from the kubeconfig, so there is no MITM.
   - Fix: on EADDRINUSE, generate a new `endpointId`, persist it, rewrite the kubeconfigs and report it in status, with a test.
   - Reject HMAC challenge-response.
   - Where to change: plan Task 10 steps 3 and 5; spec 6.5.

10. **Helper inherits `NODE_OPTIONS`.** Final severity: MINOR. Fix: the defender's.
    - Verified: the proxy env is `{...process.env}` and the repo has no fuse configuration.
    - That `NODE_OPTIONS` is honoured under `ELECTRON_RUN_AS_NODE` unless the nodeOptions fuse is off is from knowledge, medium-high confidence. The fix is harmless either way.
    - Add `NODE_OPTIONS=""` to the exec env. The self-test spawns with `{...process.env, ...execEnv}`.
    - Where to change: plan Task 4; spec 6.4.

11. **Activation fails without Credentials.** Final severity: MINOR. Fix: as both agreed.
    - Guard the nonce, server and catalog behind `isAvailable()`. Still register IPC and status, with `storage: "unavailable"`.
    - Where to change: plan Task 10 step 3.

12. **Context name unspecified.** Final severity: MINOR (trivial). Fix: as both agreed.
    - Name the cluster, context and user `clusterKey`, and set `current-context`. Assert both in the Task 4 test.

13. **az default FQDN wording.** Final severity: MINOR (doc only). Fix: as both agreed.
    - `az aks get-credentials` defaults to the private FQDN for a private cluster, and `--public-fqdn` opts into the public one (from knowledge, high confidence).
    - Keep the chosen default and fix the rationale in spec 6.4.

14. **`expiresOn` can be null.** Final severity: MINOR (trivial). Fix: the defender's.
    - msal `AuthenticationResult.expiresOn` is `Date | null` (from knowledge, high confidence).
    - Map null to now + 5 min. Where to change: plan Task 8, with one test.

## Missed by both

A. **Expired cached admin credential loops.** The broker returns the admin cert from cache with `expirationTimestamp` set to the cert's notAfter. After expiry, client-go runs the helper again, and the broker hands back the same expired cert forever. Fix: the broker treats a cached admin credential that is expired or within about 1 h of notAfter as missing, and calls `listClusterAdminCredential` again. Where to change: plan Task 8, with a test; spec 6.5.

B. **The socket file can be removed by tmp cleaners.** This is folded into ruling 1 (`XDG_RUNTIME_DIR` and the watchdog).
