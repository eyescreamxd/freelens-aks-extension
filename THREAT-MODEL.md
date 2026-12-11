# Threat model: freelens-aks-extension

<!-- threat-model-format: 1 -->

## System

A Freelens v2 extension. It signs in to Microsoft Entra ID with MSAL, lists AKS clusters through Azure
Resource Manager, and writes one kubeconfig per cluster whose exec entry runs `helper.mjs`. The helper
gets each credential from the running extension over a local socket or named pipe. It runs on the user's
own desktop (macOS, Linux, Windows), as that user, inside Freelens. What ships is `dist/` (`main.js`,
`renderer.js`, `helper.mjs`). Tests, `test/`, `environment-tests/`, `build/` and `docs/` do not ship.

## Principals

- P1 Another OS account on the same machine: Controls: files and names in shared temporary folders
  (`/tmp`, `os.tmpdir()`), and on Windows named pipes it can create or connect to. Trusted for: nothing.
- P2 A remote party that controls data Azure returns: the display names, FQDNs, resource IDs and
  kubeconfigs in ARM responses of subscriptions the user can read (for example a co-owner of a
  subscription). Controls: the content of ARM and credential responses. Trusted for: nothing.
- P3 A web page or process that reaches the MSAL loopback redirect listener during a sign-in.
  Controls: requests to `localhost`. Trusted for: nothing.
- P4 A process of the same OS user (another app, another Freelens extension). Controls: everything the
  user's account can read and write. Trusted for: everything (accepted, see N1).
- P5 The Freelens renderer of this extension. Controls: the arguments of the `aks:*` IPC calls.
  Trusted for: the user's own actions; its arguments are still checked.
- P6 The user editing files by hand: the extension store `aks-connector-store.json` and the
  kubeconfigs. Trusted for: their own settings; values that reach paths, servers or ARM are checked.

## Assets

- A1 Entra refresh and access tokens (MSAL cache): an attacker acts as the user against Azure and AKS.
- A2 Cluster admin credentials (client certificate and key, or token): full control of a cluster.
- A3 The helper nonce and the per-cluster keys derived from it: they let a process ask for A1 or A2.
- A4 The integrity of the kubeconfigs: a changed server or CA sends credentials to another host.

## Wanted

- W1 A process of another OS account obtains a token or admin credential through the helper endpoint
  or a file. Where: S1, S3. Why: the endpoint and files are the only way across accounts. (assumed)
- W2 A secret (A1, A2, A3) is written to disk in clear text, or to a log or error message, even
  for a moment. Where: S1, S2, S3, S5. Why: anti-goal of the spec §2.
- W3 Data from ARM changes where a credential or token is sent: a kubeconfig server outside the
  cluster's own FQDNs, an ARM request outside `management.azure.com`, a file path outside the data
  folder. Where: S2, S3. (assumed)
- W4 A sign-out, uninstall or reset leaves a usable secret or kubeconfig behind, or a request that
  started before it stores or hands out a secret after it. Where: S4, S5.
- W5 A sign-in or a connection starts without an explicit user action. Where: S4. Why: anti-goal §2.

## Not wanted

- N1 Attacks by a process of the same OS user (P4), including other Freelens extensions: they can read
  the keychain-backed store, the kubeconfigs and the per-cluster keys. Reason: accepted risk.
  Source: spec §3 and §6.5; Freelens `docs/extensions/api.md`, Credentials "Not guaranteed".
- N2 A denial of service by a party that takes the endpoint name or floods the local endpoint.
  Reason: accepted; the spec allows only denial of service there. Source: spec §6.5.
- N3 Use of the Azure CLI public client ID by default. Reason: accepted decision. Source: spec §5.

## Validation

- V1 A finding names the principal (P1–P6), the input it controls, and the path in `src/` from that
  input to the secret, file or request, with file and symbol for each step.
- V2 A finding about a race names the two operations, the order that breaks the property, and the
  state that is left; the existing tests in `src/main/*.test.ts` show the intended order.
- V3 Unit tests run with `pnpm test` (Vitest, no network). A parser or protocol finding can be checked
  with a test beside the module it names.

## Surfaces

### S1 Helper endpoint and exec helper

- paths: `src/main/helper-server.ts`, `src/main/endpoint.ts`, `src/helper/**`, `src/main/broker.ts`
- reached by: P1, P4
- input: connections and lines on the unix socket `<tmp>/flaks-<id>/s.sock` or the pipe
  `\\.\pipe\freelens-aks-<id>`; the helper's argv and environment from the kubeconfig.
- invariants:
  - I1 No credential is sent before both sides prove the cluster key with HMAC over fresh challenges,
    compared in constant time. Enforced: `src/helper/protocol.ts` `handshakeProof`, `proofMatches`.
  - I2 The POSIX socket folder is a real directory of the current user with mode 0700 before the server
    listens and before the helper connects. Enforced: `src/main/helper-server.ts` `HelperServer`,
    `src/helper/endpoint-dir.ts` `checkEndpointDir`.
  - I3 The server bounds line size, idle time, handshake time, response time and pending connections.
    Enforced: `src/main/helper-server.ts` `MAX_PENDING`.
  - I4 The helper accepts at most 64 KiB and only the fields of an ExecCredential status.
    Enforced: `src/helper/protocol.ts` `MAX_RESPONSE_BYTES`, `src/helper/index.ts`.
- sinks: tokens and admin credentials written to the helper's stdout.

### S2 Azure Resource Manager and credential responses

- paths: `src/main/arm-client.ts`, `src/main/discovery.ts`, `src/main/kubeconfig.ts`,
  `src/common/store-shape.ts`, `src/main/http.ts`
- reached by: P2
- input: tenants, subscriptions, managed clusters, paging links and kubeconfigs from ARM.
- invariants:
  - I5 The ARM token is sent only to `https://management.azure.com`, also for `nextLink`.
    Enforced: `src/main/arm-client.ts` `isArmUrl`.
  - I6 A stored server is https on the cluster's own fqdn or private fqdn, with a CA; otherwise the
    kubeconfig points at `cluster-unavailable.invalid`. Enforced: `src/common/store-shape.ts`
    `isClusterEndpoint`, `src/main/catalog.ts` `UNAVAILABLE_SERVER`.
  - I7 Secrets in a credential response are dropped in memory; only server and CA are kept.
    Enforced: `src/main/discovery.ts` `fetchConfig`, `src/main/kubeconfig.ts` `parseAksKubeconfig`.
- sinks: kubeconfig servers, ARM requests with the user's token, file paths built from tenant IDs.

### S3 Files on disk

- paths: `src/main/kubeconfig.ts`, `src/main/safe-storage-credentials.ts`, `src/main/credentials.ts`,
  `src/main/self-test.ts`, `src/main/fs-util.ts`
- reached by: P1, P6
- input: existing files, links and folders in the data folder and the temporary folder.
- invariants:
  - I8 Kubeconfigs hold no secret, only server, CA and an exec entry with the cluster key.
    Enforced: `src/main/kubeconfig.ts` `buildExecKubeconfig`.
  - I9 Path segments are a GUID tenant and a 64-hex cluster key; writes go through a `wx` temp file
    and a rename, with mode 0600 in 0700 folders. Enforced: `src/main/kubeconfig.ts` `KubeconfigWriter`.
  - I10 Each safeStorage value is encrypted together with its key name and checked on read.
    Enforced: `src/main/safe-storage-credentials.ts` `SafeStorageCredentials`.
- sinks: file writes and removals in the data folder.

### S4 Renderer IPC and sign-in

- paths: `src/main/handlers.ts`, `src/main/auth.ts`, `src/main/index.ts`, `src/renderer/**`
- reached by: P3, P5
- input: `aks:*` IPC arguments; the loopback redirect of the browser sign-in.
- invariants:
  - I11 Every IPC argument is checked before use: cluster keys must be listed, tenants are a GUID or
    a DNS name, overrides keep known fields only. Enforced: `src/main/handlers.ts` `createHandlers`.
  - I12 The sign-in URL is opened only when it is https. Enforced: `src/main/index.ts` `openInBrowser`.
  - I13 One interactive sign-in at a time, bounded by a timeout and ended by Cancel. Enforced:
    `src/main/handlers.ts` `interactive`.
  - I17 A sign-in that completes after its timeout or Cancel adds no new account: MSAL keeps its
    loopback listener open, and another party may finish it. Enforced: `src/main/handlers.ts`
    `interactive`.
- sinks: MSAL interactive and silent calls, store writes, catalog applies.

### S5 Lifecycle: sign-out, uninstall, reinstall, deactivation

- paths: `src/main/controller.ts`, `src/main/uninstall.ts`, `src/main/handover.ts`,
  `src/main/activation.ts`, `src/main/secret-store.ts`, `src/main/catalog.ts`
- reached by: P5 (user actions), the host's extension lifecycle
- input: the order of sign-out, refresh, admin fetches, deactivation and a new activation.
- invariants:
  - I14 No admin secret or Entra token is stored or handed out after a sign-out or reset that began
    during its fetch or its cache write. Enforced: `src/main/broker.ts` `withAdminWritesBlocked`,
    `isStale`, checked after every await of `entra` and `loadAdmin`.
  - I15 The last sign-out removes the MSAL cache, admin secrets, kubeconfigs and entities, and
    rotates the nonce. Enforced: `src/main/handlers.ts` `signOut`.
  - I16 A stopped instance writes nothing after its drain, and a deletion it can no longer make fails
    instead of reporting success. Enforced: `src/main/index.ts` `stopServing`, `REFUSED_WHEN_SEALED`.
  - I18 A new instance reads the store only after the previous instance's uninstall wipe has ended.
    Enforced: `src/main/handover.ts` `takeOver`.
  - I19 The install marker moves to a new install only after its wipe ran to the end; otherwise the
    next activation wipes again. Enforced: `src/main/uninstall.ts` `checkReinstall`.
- sinks: deletions of secrets and files; writes of a late fetch.

## Global invariants

- G1 No token, certificate, key or nonce appears in a log line, an IPC error or a status message.
  Enforced: `src/main/controller.ts` `errorMessage`.
