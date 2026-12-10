# Freelens AKS Connector — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** плагин Freelens v2. Пользователь входит в Entra ID и видит все свои AKS-кластеры в каталоге. Подключение идёт без секретов на диске: креды выдаёт exec-помощник в момент подключения.

**Architecture:**
- Main-часть плагина владеет всей работой. Она входит в Entra через MSAL и строит список кластеров через ARM. Она пишет kubeconfig без секретов и наполняет каталог через `addCatalogSource`. Она выдаёт креды по named pipe или unix socket.
- `dist/helper.mjs` — отдельный бандл. Freelens-прокси запускает его как exec credential plugin: `process.execPath` с `ELECTRON_RUN_AS_NODE=1`.
- Renderer показывает вкладку в Preferences, пункты меню кластера и вкладку «Azure» в настройках кластера.
- Логика вынесена в чистые модули с внедряемыми зависимостями: `fetch`, `ExtensionCredentials`, MSAL, файловая система. Тонкий слой связки с хостом проверяется вручную.

**Tech Stack:**
- TypeScript в ESM, Vite (Rolldown) и Vitest из шаблона `freelensapp/freelens-example-extension`.
- `@azure/msal-node` и `yaml` бандлятся в main.
- ARM REST вызывается через глобальный `fetch`. `node:net`, `node:crypto` и `node:fs/promises` доступны только в main и в helper.

**Spec:** `docs/superpowers/specs/2026-11-16-aks-connector-design.md` — исполнитель читает спецификацию вместе с этим планом.

## Global Constraints

- Хост: Freelens `^2.0.0` (`engines.freelens`), Node `>= 24`. Main-entry — ESM, иначе hot reload не работает.
- Нативные модули (`.node`) запрещены. Код поставляется только в бандлах `dist/main.js`, `dist/renderer.js` и `dist/helper.mjs`.
- В renderer нет Node и Electron. Шаблонный плагин `no-node-in-renderer` должен падать на импорте Node или Electron.
- Секреты хранятся только в `Common.Credentials.forExtension(this)`. Ключ — 1–128 символов `[A-Za-z0-9._-]` и не содержит имён, тенантов и хостов. Значение не длиннее 64 KiB в UTF-8. Если `isAvailable()` возвращает `false`, вход не предлагается и токены не кэшируются в памяти.
- Ни токены, ни refresh token, ни `client-key-data`, ни `client-certificate-data` admin-учётки, ни `token` admin-учётки не попадают на диск и в логи. Nonce в логи тоже не попадает.
- Client ID по умолчанию: `04b07795-8ddb-461a-bbee-02f9e1bf7b46` (Azure CLI). Authority: `https://login.microsoftonline.com/organizations`, для отдельного тенанта — `https://login.microsoftonline.com/<tenantId>`.
- Scope ARM: `https://management.azure.com/.default`. Scope AKS: `6dae42f8-4368-4678-94ff-3960e28e3630/.default`.
- Версии ARM API: `Microsoft.ContainerService` — `2024-09-01`, `/tenants` и `/subscriptions` — `2022-12-01`. Через context7 или документацию Azure REST нужно проверить, что эти версии поддерживают `listClusterUserCredential` и параметр `server-fqdn`.
- Несколько учёток Entra в одном кэше MSAL. Учётку идентифицирует `homeAccountId`. Кластер, видимый из нескольких учёток, — одна сущность. Учётка подключения: переопределение, если оно в списке видящих учёток, иначе первая по порядку входа. Ключи `Credentials` не содержат UPN и `homeAccountId`.
- `metadata.source` сущностей — `"azure-aks"`. Метки каталога: `azure-account` (UPN учётки подключения), `azure-tenant`, `azure-subscription`, `azure-resource-group`, `azure-region`, `aks-auth` (`entra` | `entra-azure-rbac` | `admin` | `unavailable`), `aks-private` (`true` | `false`), `aks-power-state`.
- Kubeconfig лежит в `<getExtensionFileFolder()>/kubeconfigs/<tenantId>/<clusterKey>.yaml`, где `clusterKey` = `sha256(resourceId.toLowerCase())` в hex. Права: файл `0600`, каталоги `0700` (на POSIX). Запись атомарная: temp-файл, затем rename. Файл перезаписывается только при изменении содержимого.
- Exec в kubeconfig: `apiVersion: client.authentication.k8s.io/v1`, `interactiveMode: Never`, `provideClusterInfo: false`. В env передаются `ELECTRON_RUN_AS_NODE=1`, `NODE_OPTIONS=""`, `FREELENS_AKS_ENDPOINT` и `FREELENS_AKS_KEY` (ключ кластера, выведенный из nonce; протокол 2, спека п. 6.5). Имена cluster, context и user равны `clusterKey`, `current-context` тоже равен `clusterKey`.
- Путь к помощнику в kubeconfig — `<getExtensionFileFolder()>/bin/helper.mjs`, стабильная копия `dist/helper.mjs`. Каталог установки tarball содержит версию и удаляется при обновлении плагина, поэтому ссылаться на него нельзя.
- Endpoint строится из `endpointId` (16 hex), который хранится в `AksStore` и одинаков для обеих платформ.
  - Windows: `\\.\pipe\freelens-aks-<endpointId>`.
  - POSIX: `<base>/flaks-<endpointId>/s.sock`. `<base>` — `$XDG_RUNTIME_DIR` на Linux, если переменная задана, иначе `os.tmpdir()`.
  - Каталог создаётся с правами `0700`, затем проверяется через `lstat`: настоящий каталог (не symlink), владелец — текущий uid, права `0700`. Если проверка не прошла, создаётся новый `endpointId` и kubeconfig переписываются.
  - Путь длиннее 100 байт отклоняется: лимит `sun_path` — 104 байта на macOS и 108 на Linux.
  - Если `listen` вернул `EADDRINUSE`, создаётся новый `endpointId`, kubeconfig переписываются, событие отражается в статусе.
  - Watchdog раз в 5 минут проверяет, что socket-файл на месте, и при пропаже повторяет `listen`: системные очистители temp удаляют старые файлы.
- Nonce (32 байта, hex) создаётся один раз и хранится в `Credentials` (`helper.nonce.v2`; прежний `helper.nonce` удаляется). «Выйти» из последней учётки перевыпускает nonce.
- Helper повторяет подключение к endpoint до 30 с и ждёт ответа до 60 с. При ошибке пишет сообщение в stderr и завершается с кодом 1.
- `listClusterUserCredential` вызывается один раз на кластер: при первом обнаружении и по «Обновить конфиг кластера». Из ответа берутся сервер и CA, они кэшируются в `ExtensionStore`. Всё остальное из ответа отбрасывается в памяти. Сервер другого вида (public/private) строится как `https://<fqdn|privateFQDN из ARM>:443` с тем же CA. Если нужного FQDN в ARM нет, переключение недоступно.
- Список кластеров (`clusters: Record<key, AksCluster>`) сохраняется в `AksStore` после каждого обновления. Из него читают активация, брокер, `isKnown` и вкладка «Azure» (`ExtensionStore` синхронизирует main и renderer).
- Каждая сущность каталога получает настоящий exec-kubeconfig. Если endpoint из credential нет (нет прав на конфиг) или у кластера нет годного FQDN, сервер — `https://cluster-unavailable.invalid:443` без CA: с системными корнями сервер из ARM без CA принял бы любой публичный хост. Брокер отвечает по такому ключу явной причиной, helper печатает её в stderr. Хост всегда выставляет `status.enabled = true` (`manager.ts`), поэтому показать кластер отключённым нельзя.
- Admin-креды запрашиваются только из брокера в момент exec. Они кэшируются в `Credentials` под ключом `admin.<clusterKey>`. Кэш, который истёк или истекает в течение часа, считается отсутствующим. По 401/403 кэш автоматически не сбрасывается. «Обновить конфиг кластера» сбрасывает и admin-кэш.
- Запись кэша MSAL сериализуется: кэш читается один раз при первом обращении, записи идут цепочкой promise, порядок записи — чанки, затем count, затем удаление хвоста. Нечитаемый кэш считается пустым (нужен повторный вход). Чанк — не больше 60 000 байт UTF-8, режется по границе символа.
- Режимы подключения задаёт п. 6.3 спецификации. Режим `entra` возможен только при `aadProfile.managed === true`.
- Адрес сервера по умолчанию — публичный FQDN, если он есть. Иначе private FQDN. У кластера адрес можно переопределить.
- Параллелизм вызовов credential по умолчанию — 4. ARM-запрос: таймаут 30 с, до 3 повторов на 429/5xx с учётом `Retry-After`, иначе экспоненциально от 1 с.
- UI-тексты на английском, как в остальном Freelens. Это решение координатора, его можно поменять.
- Заголовки файлов не нужны: это отдельный репозиторий, не Freelens. Перед коммитом запускать `pnpm biome:check`, `pnpm type:check` и `pnpm test`.

## Review Focus

1. **Entra-токен истекает через ~1 ч при открытом кластере.** Пользователь ожидает, что сессия не рвётся. Брокер обязан вернуть `expirationTimestamp` из `expiresOn` MSAL, тогда client-go сам вызовет помощника заново. Тест в Task 8.
2. **Freelens стартует и переподключает кластер раньше, чем активируется плагин.** Пользователь ожидает подключения без ошибки. Helper повторяет попытки до 30 с, а endpoint и nonce стабильны между активациями. Тесты в Task 6 и Task 5.
3. **Тенант требует MFA или Conditional Access, или в тенанте нет подписок.** Пользователь ожидает, что остальные тенанты в списке, а проблемный помечен «needs sign-in». Падения быть не должно. Тест в Task 9.
4. **Одинаковые имена кластеров в разных RG и подписках.** Пользователь ожидает разные сущности и разные файлы, а в каталоге имена различимы по меткам. Тест в Task 9.
5. **Повторное обновление, когда кластер подключён и не изменился.** Пользователь ожидает, что соединение не рвётся и файл не переписывается. Тесты в Task 4 (запись только при изменении) и Task 9 (существующий кластер не отключается).
6. **Выход из одной из двух учёток.** Пользователь ожидает:
   - кластеры, видимые только через эту учётку, отключаются и исчезают;
   - кластеры, видимые и через вторую учётку, остаются, а при следующем подключении берут токен второй учётки;
   - вторая учётка не требует повторного входа.

   Тесты в Task 7 и Task 9.

---

## Структура файлов

```text
src/common/model.ts              типы AksCluster/Overrides, выбор режима и сервера (чисто, общий)
src/common/ipc.ts                имена IPC-каналов и типы сообщений main↔renderer
src/common/store.ts              AksStore (ExtensionStore): clientId, concurrency, overrides, clusterInfo, endpoint
src/main/index.ts                AksMain: связка с хостом (тонкий слой)
src/main/arm-client.ts           ARM REST: tenants/subscriptions/clusters/credentials, retry/timeout
src/main/kubeconfig.ts           parseAksKubeconfig, buildExecKubeconfig, KubeconfigWriter
src/main/secret-store.ts         SecretStore поверх ExtensionCredentials (чанки, admin, nonce)
src/main/auth.ts                 AuthService (MSAL, cache plugin, NeedsSignInError)
src/main/broker.ts               CredentialBroker: ExecCredential по clusterKey
src/main/discovery.ts            DiscoveryService: обход тенантов/подписок, credential один раз
src/main/catalog.ts              AksCatalog: сущности KubernetesCluster, удаление с disconnect
src/main/helper-server.ts        HelperServer: net-сервер, nonce, endpoint
src/main/self-test.ts            установка helper в стабильный путь и проверка запуска через ELECTRON_RUN_AS_NODE
src/main/handlers.ts             обработчики IPC (функция над сервисами)
src/helper/protocol.ts           HelperRequest/HelperResponse, ExecCredential (общий main+helper)
src/helper/index.ts              точка входа helper
src/renderer/index.tsx           AksRenderer: appPreferences, entitySettings, обработчик меню
src/renderer/preferences.tsx     вкладка Preferences: статус, Sign in/Refresh/Sign out, client ID
src/renderer/azure-settings.tsx  вкладка «Azure» в настройках кластера
src/renderer/context-menu.ts     пункты меню для source azure-aks
```

Тесты лежат рядом с модулями (`*.test.ts`), как в шаблоне.

---

### Task 1: Каркас из шаблона и третий бандл helper

**Files:**
- Create: дерево шаблона `freelensapp/freelens-example-extension@main` в корне репозитория. Без `.git`. Без примеров CRD: `examples/`, `integration/fixtures/v1alpha*`, `src/renderer/{api,details,menus,pages,icons}`, `src/common/store/*`.
- Modify: `package.json` — поля `name: "freelens-aks-extension"`, `description`, `repository`, `author`, `version: "0.1.0-0"`. Убрать `publishConfig`. В `build` добавить `vite build --mode helper`, в `dev` — `dev:helper`. Добавить зависимости `@azure/msal-node` и `yaml` (точные версии, как в шаблоне).
- Modify: `vite.config.mjs` — добавить `entryPoints.helper`: `entry: "src/helper/index.ts"`, `platform: "node"`, `external` как у main, без `hostModules` и react. Выход — `dist/helper.mjs`.
- Create: `src/main/index.ts`, `src/renderer/index.tsx`, `src/helper/index.ts` с пустыми классами или функциями.
- Modify: `README.md`, `AGENTS.md` — короткое описание плагина и команды из шаблона.

**Interfaces:**
- Produces: `pnpm build` собирает `dist/main.js`, `dist/renderer.js` и `dist/helper.mjs`. Тестовая заглушка хоста `test/freelens-extensions.ts` остаётся.

- [ ] **Step 1:** Пройти навык `plugins/freelens/skills/create-extension` из репозитория Freelens (`C:\Users\Alex\Desktop\freelens\plugins\freelens\skills\create-extension\SKILL.md`). Каждый файл шаблона отнести к группе keep, adapt, remove или rewrite.
- [ ] **Step 2:** Добавить режим `helper` в `vite.config.mjs`. Проверка: `pnpm install && pnpm build`. Ожидается, что в `dist/` есть `main.js`, `renderer.js` и `helper.mjs`.
- [ ] **Step 3:** Запустить `pnpm type:check && pnpm test && pnpm biome:check && pnpm knip:check`. Всё должно быть зелёным. Удалённые примеры не должны оставлять мёртвых импортов.
- [ ] **Step 3a:** В `.github/workflows/unit-tests.yaml` добавить матрицу `os: [macos-latest, windows-latest]` для `pnpm test`. Workflows шаблона, завязанные на Freelens-организацию (`claude*.yaml`, `release.yaml`, `npm-version.yaml`, `tag.yaml`), отнести к группе remove или adapt по навыку. Workflow `integration-tests.yaml` удалить вместе с примерами. Проверка: `pnpm dlx @action-validator/cli` или `actionlint`, если они доступны; иначе только `yamllint`.
- [ ] **Step 4:** Установить плагин в Freelens из папки репозитория (Preferences → Extensions → путь к папке). Плагин должен активироваться без ошибок в логе main.
- [ ] **Step 5:** Commit `chore: scaffold extension from freelens-example-extension`.

---

### Task 2: Модель кластера и выбор режима

**Files:**
- Create: `src/common/model.ts`
- Test: `src/common/model.test.ts`

**Interfaces:**
- Produces:

```ts
export type AuthMode = "entra" | "admin";
export type ServerKind = "public" | "private";
export interface AksCluster {
  key: string;
  resourceId: string;
  name: string;
  tenantId: string;
  tenantName: string;
  subscriptionId: string;
  subscriptionName: string;
  resourceGroup: string;
  location: string;
  kubernetesVersion: string;
  powerState: "Running" | "Stopped" | "Unknown";
  aadManaged: boolean;
  aadLegacy: boolean;
  azureRbac: boolean;
  localAccountsDisabled: boolean;
  privateCluster: boolean;
  fqdn?: string;
  privateFqdn?: string;
  accountIds: string[]; // homeAccountId учёток, которые видят кластер, в порядке входа
}
export interface ClusterOverrides {
  mode?: AuthMode;
  server?: ServerKind;
  accountId?: string;
}
export function selectAccount(c: AksCluster, o?: ClusterOverrides): string | undefined;
export function availableModes(c: AksCluster): AuthMode[]; // порядок: entra, admin
export function selectAuthMode(c: AksCluster, o?: ClusterOverrides): AuthMode | undefined; // undefined = unavailable
export function selectServerKind(c: AksCluster, o?: ClusterOverrides): ServerKind | undefined;
export function authLabel(c: AksCluster, o?: ClusterOverrides): "entra" | "entra-azure-rbac" | "admin" | "unavailable";
```

- [ ] **Step 1: Написать падающие тесты** (фабрика `cluster(partial)` в тесте):
  - `aadManaged:true, localAccountsDisabled:false` → `availableModes` = `["entra","admin"]`, `selectAuthMode` = `"entra"`; с `o.mode:"admin"` → `"admin"`.
  - `aadManaged:true, azureRbac:true` → `authLabel` = `"entra-azure-rbac"`.
  - `aadLegacy:true, localAccountsDisabled:false` → `["admin"]`; `o.mode:"entra"` игнорируется → `"admin"`.
  - `aadLegacy:true, localAccountsDisabled:true` → `[]`, `selectAuthMode` = `undefined`, `authLabel` = `"unavailable"`.
  - нет AAD, `localAccountsDisabled:true` → `undefined`.
  - `selectAccount`: `accountIds:["a","b"]` → `"a"`; `o.accountId:"b"` → `"b"`; `o.accountId:"x"` (нет в списке) → `"a"`; `accountIds:[]` → `undefined`.
  - `selectServerKind`: `fqdn` есть → `"public"`; только `privateFqdn` → `"private"`; `o.server:"private"` при наличии `privateFqdn` → `"private"`; `o.server:"public"` без `fqdn` → `"private"`; ни одного → `undefined`.
- [ ] **Step 2:** Запустить `pnpm vitest run src/common/model.test.ts`. Ожидается FAIL: модуля ещё нет.
- [ ] **Step 3:** Реализовать функции. Переопределение применяется, только если вариант доступен.
- [ ] **Step 4:** Тот же запуск, ожидается PASS.
- [ ] **Step 5:** Commit `feat(model): auth mode and server selection`.

---

### Task 3: ARM-клиент

**Files:**
- Create: `src/main/arm-client.ts`
- Test: `src/main/arm-client.test.ts`

**Interfaces:**
- Produces:

```ts
export type Fetch = typeof globalThis.fetch;
export type GetArmToken = (tenantId: string | undefined) => Promise<string>; // уже привязан к одной учётке; ArmClient создаётся на учётку
export interface ArmTenant {
  tenantId: string;
  displayName: string;
}
export interface ArmSubscription {
  subscriptionId: string;
  displayName: string;
  tenantId: string;
  state: string;
}
export interface ArmManagedCluster {
  id: string;
  name: string;
  location: string;
  properties: Record<string, unknown>;
}
export class ArmError extends Error {
  status: number;
  code?: string;
}
export class ArmClient {
  constructor(deps: { fetch: Fetch; getToken: GetArmToken; sleep?: (ms: number) => Promise<void>; timeoutMs?: number });
  listTenants(): Promise<ArmTenant[]>;
  listSubscriptions(tenantId: string): Promise<ArmSubscription[]>;
  listManagedClusters(tenantId: string, subscriptionId: string): Promise<ArmManagedCluster[]>;
  listUserCredential(tenantId: string, resourceId: string, server: ServerKind): Promise<string>; // base64 kubeconfig
  listAdminCredential(tenantId: string, resourceId: string, server: ServerKind): Promise<string>;
}
export function toAksCluster(
  t: ArmTenant,
  s: ArmSubscription,
  m: ArmManagedCluster,
  key: string,
  accountId: string,
): AksCluster; // accountIds: [accountId]
```

- [ ] **Step 1: Написать падающие тесты** на фейковом `fetch`, который записывает запросы:
  - `listManagedClusters` проходит по `nextLink` в 2 страницы и возвращает объединённый список. URL первой страницы содержит `api-version=2024-09-01`.
  - На 429 с `Retry-After: 2` вызывается `sleep(2000)`, затем повтор и успех. На 500 трижды подряд — `ArmError` со `status: 500` после 4 попыток.
  - На 403 повтора нет, сразу `ArmError` со `status: 403` и `code` из тела `error.code`.
  - `listUserCredential` делает POST `…/listClusterUserCredential?api-version=2024-09-01&server-fqdn=public` и возвращает `kubeconfigs[0].value`.
  - Заголовок `Authorization: Bearer <token>` берётся из `getToken(tenantId)`.
  - `toAksCluster` разбирает `aadProfile.managed`, `aadProfile.enableAzureRBAC`, `disableLocalAccounts`, `apiServerAccessProfile.enablePrivateCluster`, `fqdn`, `privateFQDN`, `powerState.code`, `kubernetesVersion` и resource group из `id`. При отсутствии `aadProfile` получается `aadManaged:false, aadLegacy:false`.
  - Текст ошибки `ArmError` не содержит токен.
- [ ] **Step 2:** Запустить `pnpm vitest run src/main/arm-client.test.ts`, ожидается FAIL.
- [ ] **Step 3:** Реализовать. Таймаут — `AbortSignal.timeout(timeoutMs ?? 30000)`. Повторы — правило из Global Constraints. Перед реализацией проверить версии API и параметр `server-fqdn` через context7 или Azure REST docs.
- [ ] **Step 4:** Запустить снова, ожидается PASS.
- [ ] **Step 5:** Commit `feat(arm): ARM client with paging and retries`.

---

### Task 4: Kubeconfig — разбор ответа AKS, сборка exec-конфига, запись

**Files:**
- Create: `src/main/kubeconfig.ts`
- Test: `src/main/kubeconfig.test.ts`

**Interfaces:**
- Consumes: `ServerKind` (Task 2).
- Produces:

```ts
export interface ClusterEndpoint {
  server: string;
  certificateAuthorityData: string;
} // base64 CA
export interface AdminSecret {
  clientCertificateData?: string;
  clientKeyData?: string;
  token?: string;
} // PEM, не base64
export function parseAksKubeconfig(base64: string): { endpoint: ClusterEndpoint; secret: AdminSecret };
export interface ExecTarget {
  execPath: string;
  helperPath: string;
  endpoint: string;
  nonce: string;
}
export function buildExecKubeconfig(name: string, clusterKey: string, ep: ClusterEndpoint, t: ExecTarget): string;
export class KubeconfigWriter {
  constructor(rootDir: string); // <extensionFolder>/kubeconfigs
  pathFor(tenantId: string, clusterKey: string): string;
  write(tenantId: string, clusterKey: string, content: string): Promise<{ path: string; changed: boolean }>;
  remove(tenantId: string, clusterKey: string): Promise<void>; // отсутствие файла — не ошибка
  listKeys(): Promise<Array<{ tenantId: string; clusterKey: string }>>;
}
```

- [ ] **Step 1: Написать падающие тесты** с fixture — обезличенным admin-kubeconfig AKS в base64 (cert, key, token):
  - `parseAksKubeconfig` возвращает `server`, `certificateAuthorityData` и `secret.clientKeyData`, начинающийся с `-----BEGIN` (то есть уже декодированный из base64).
  - `buildExecKubeconfig(...)` после `yaml.parse` содержит `users[0].user.exec.command === execPath`, `args === [helperPath, "--cluster", clusterKey]` и env с четырьмя переменными, включая `NODE_OPTIONS: ""`. `clusters[0].name`, `contexts[0].name`, `users[0].name` и `current-context` равны `clusterKey`. При `certificateAuthorityData === ""` поле `certificate-authority-data` отсутствует. Строка результата не содержит `client-key-data`, `client-certificate-data` и `token:`.
  - `KubeconfigWriter.write` во временном каталоге (`fs.mkdtemp`) создаёт `<root>/<tenant>/<key>.yaml`. Повторная запись того же содержимого возвращает `changed:false` и не меняет `mtimeMs`. На POSIX права файла — `0o600`, каталога — `0o700`. На win32 эта проверка пропускается.
  - `remove` несуществующего файла завершается без ошибки. `listKeys` возвращает записанные пары.
- [ ] **Step 2:** Запустить `pnpm vitest run src/main/kubeconfig.test.ts`, ожидается FAIL.
- [ ] **Step 3:** Реализовать на `yaml` и `node:fs/promises`. Запись: `<file>.tmp-<random>`, затем `rename`.
- [ ] **Step 4:** Запустить снова, ожидается PASS.
- [ ] **Step 5:** Commit `feat(kubeconfig): parse AKS credentials and write exec kubeconfig`.

---

### Task 5: SecretStore поверх `ExtensionCredentials`

**Files:**
- Create: `src/main/secret-store.ts`
- Test: `src/main/secret-store.test.ts`

**Interfaces:**
- Consumes: `AdminSecret` (Task 4). `ExtensionCredentials` — тип `Common.ExtensionCredentials`. Его методы: `isAvailable`, `get`, `set`, `delete`, `keys`.
- Produces:

```ts
export const CHUNK_BYTES = 60_000; // байт UTF-8, резать по границе символа (не разрывать суррогатную пару)
export class SecretStore {
  constructor(creds: Pick<Common.ExtensionCredentials, "isAvailable" | "get" | "set" | "delete" | "keys">);
  isAvailable(): Promise<boolean>;
  readMsalCache(): Promise<string | undefined>;
  writeMsalCache(serialized: string): Promise<void>; // msal.cache.count + msal.cache.<i>, хвост старых чанков удаляется
  getAdmin(clusterKey: string): Promise<AdminSecret | undefined>;
  setAdmin(clusterKey: string, s: AdminSecret): Promise<void>;
  deleteAdmin(clusterKey: string): Promise<void>;
  getOrCreateNonce(): Promise<string>; // helper.nonce, 32 байта hex
  rotateNonce(): Promise<string>;
  clearAll(): Promise<void>; // все ключи плагина
}
```

- [ ] **Step 1: Написать падающие тесты** на in-memory фейке, который проверяет лимиты C5 так же, как хост: ключ подходит под `^[A-Za-z0-9._-]{1,128}$`, значение не длиннее 65536 байт UTF-8, иначе `TypeError`.
  - Кэш MSAL длиной 150 000 ASCII-символов записывается в 3 чанка и читается обратно без изменений. Затем запись 10 символов оставляет `msal.cache.count = "1"` и удаляет `msal.cache.1` и `msal.cache.2`.
  - Кэш из 150 000 символов кириллицы и эмодзи записывается без `TypeError` от фейка, каждый чанк не длиннее 65 536 байт, чтение возвращает исходную строку.
  - Две перекрывающиеся `writeMsalCache("A…")` и `writeMsalCache("B…")` без `await` между ними: после обеих `readMsalCache()` возвращает `"B…"` целиком, `count` совпадает с числом чанков.
  - Порядок вызовов фейка при записи: все `set` чанков, затем `set` count, затем `delete` хвоста.
  - Чанк отсутствует при заданном count: `readMsalCache()` возвращает `undefined`.
  - `getOrCreateNonce` дважды возвращает одно и то же значение (64 hex-символа). `rotateNonce` возвращает другое.
  - `setAdmin`, затем `getAdmin` дают то же самое. Ключ — `admin.<clusterKey>`.
  - `clearAll` оставляет `keys()` пустым.
- [ ] **Step 2:** Запустить `pnpm vitest run src/main/secret-store.test.ts`, ожидается FAIL.
- [ ] **Step 3:** Реализовать.
- [ ] **Step 4:** Запустить снова, ожидается PASS.
- [ ] **Step 5:** Commit `feat(secrets): chunked MSAL cache, admin creds and nonce in Credentials`.

---

### Task 5b: Запасное хранилище на Electron `safeStorage`

_(решение пользователя 2026-11-17)_ `Common.Credentials` есть только в Freelens после 2.0.0. В опубликованном 2.0.0 и в его `@freelensapp/extensions` этого API нет. На таком хосте плагин шифрует значения сам через Electron `safeStorage`, с той же защитой: DPAPI или Keychain. Если хост отдаёт `Common.Credentials`, плагин использует его.

**Files:**

- Create: `src/main/safe-storage-credentials.ts`, `src/main/credentials.ts`
- Test: `src/main/safe-storage-credentials.test.ts`, `src/main/credentials.test.ts`

**Interfaces:**

- Consumes: `CredentialsLike` (Task 5, `src/main/secret-store.ts`).
- Produces:

```ts
// safe-storage-credentials.ts
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(enc: Buffer): string;
  getSelectedStorageBackend?(): string; // только Linux
}
export const LINUX_BACKENDS = ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"];
export class SafeStorageCredentials implements CredentialsLike {
  constructor(deps: { safeStorage: SafeStorageLike; filePath: string; platform: NodeJS.Platform });
}
// credentials.ts
export function resolveCredentials(deps: {
  hostCredentials?: { forExtension(ext: object): CredentialsLike }; // Common.Credentials, если есть
  extension: object;
  safeStorage: SafeStorageLike;
  folder: string;
  platform: NodeJS.Platform;
}): Promise<{ credentials: CredentialsLike; source: "host" | "safeStorage" }>;
```

- [ ] **Step 1: Написать падающие тесты `safe-storage-credentials.test.ts`.** Использовать фейк `safeStorage` (encrypt = reverse + префикс) и временный каталог.
  - `set`, затем `get` возвращает значение. Файл `<folder>/credentials.json` существует, его содержимое не содержит открытого значения. На POSIX права файла `0600`.
  - Пять методов ведут себя как `Credentials` из C5:
    - `keys()` отсортирован;
    - `delete` отсутствующего ключа не ошибка;
    - ключ вне `^[A-Za-z0-9._-]{1,128}$` или значение больше 65536 байт UTF-8 дают `TypeError`;
    - тексты ошибок не содержат ни значения, ни ключа.
  - `isAvailable()`: `isEncryptionAvailable() === false` → `false`. На `linux` с backend `basic_text` → `false`, с `gnome_libsecret` → `true`. Если `isAvailable()` равен `false`, остальные методы отклоняются.
  - 20 параллельных `set` без `await` между ними: все значения на месте, файл читается. Записи сериализуются, запись атомарная (temp + rename).
  - Повреждённый файл: все методы отклоняются с ошибкой без содержимого. Файл не перезаписывается.
- [ ] **Step 2: Написать падающие тесты `credentials.test.ts`.**
  - Если `hostCredentials` есть, результат — `source: "host"`. Существующий `credentials.json` удаляется, потому что старые значения больше не нужны и не должны лежать на диске.
  - Если `hostCredentials` нет, результат — `source: "safeStorage"`, файл `<folder>/credentials.json`.
- [ ] **Step 3:** Запустить `pnpm vitest run src/main/safe-storage-credentials.test.ts src/main/credentials.test.ts`, ожидается FAIL.
- [ ] **Step 4:** Реализовать. Формат файла: `{ "version": 1, "values": { "<key>": "<base64 ciphertext>" } }`. Записи идут цепочкой promise. Каталог создаётся с правами `0700`.
- [ ] **Step 5:** Запустить снова, ожидается PASS. Затем полный набор проверок.
- [ ] **Step 6:** Commit `feat(secrets): safeStorage fallback when the host has no Credentials`.

Task 10 подключает это так: `resolveCredentials({ hostCredentials: (Common as any).Credentials, extension: this, safeStorage: electron.safeStorage, folder, platform: process.platform })`. Тип хоста проверяется во время выполнения. Источник хранилища показывается в статусе.

---

### Task 6: Протокол, HelperServer и helper

**Files:**
- Create: `src/helper/protocol.ts`, `src/main/helper-server.ts`, `src/helper/index.ts`
- Test: `src/main/helper-server.test.ts`, `src/helper/index.test.ts`

**Interfaces:**
- Produces:

```ts
// protocol.ts — без импортов хоста
export interface HelperRequest {
  nonce: string;
  clusterKey: string;
}
export interface ExecCredentialStatus {
  token?: string;
  clientCertificateData?: string;
  clientKeyData?: string;
  expirationTimestamp?: string;
}
export type HelperResponse = { ok: true; status: ExecCredentialStatus } | { ok: false; error: string };
export function execCredential(status: ExecCredentialStatus): object; // { apiVersion:"client.authentication.k8s.io/v1", kind:"ExecCredential", status }
// Один запрос = одна строка JSON + "\n", один ответ = одна строка JSON + "\n".

// helper-server.ts
export type Resolve = (clusterKey: string) => Promise<ExecCredentialStatus>;
export function endpointPath(platform: NodeJS.Platform, base: string, endpointId: string): string; // бросает, если > 100 байт на POSIX
export function prepareEndpointDir(path: string, uid: number): Promise<"ok" | "unsafe">; // mkdir 0700 + lstat-проверки
export class EndpointInUseError extends Error {}
export class HelperServer {
  constructor(deps: {
    endpoint: string;
    getNonce: () => string;
    resolve: Resolve;
    isKnown: (key: string) => boolean;
    watchdogMs?: number /* 300_000 */;
  });
  start(): Promise<void>; // на POSIX удаляет устаревший socket-файл перед listen; EADDRINUSE → EndpointInUseError
  stop(): Promise<void>; // останавливает и watchdog
}

// helper/index.ts
export async function runHelper(
  argv: string[],
  env: Record<string, string | undefined>,
  io: {
    connect: (endpoint: string) => import("node:net").Socket;
    stdout: (s: string) => void;
    stderr: (s: string) => void;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
  },
): Promise<number>; // код выхода
```

- [ ] **Step 1: Написать падающие тесты** для `HelperServer` на настоящем `net`-сервере. Endpoint: на POSIX — socket во временном каталоге, на win32 — `\\.\pipe\freelens-aks-test-<random>`.
  - При верном nonce и известном ключе сервер отвечает `ok:true` со статусом из `resolve`.
  - При неверном nonce — `ok:false`, `error: "unauthorized"`, `resolve` не вызывается.
  - При неизвестном ключе — `ok:false`, `error: "unknown cluster"`.
  - Если `resolve` бросает `Error("Sign in to Azure again")`, сервер возвращает `ok:false` с этим текстом.
  - Устаревший socket-файл не мешает `start()`.
  - `endpointPath("darwin", "/x".repeat(60), id)` бросает ошибку длины. `endpointPath("win32", …)` даёт `\\.\pipe\freelens-aks-<id>`.
  - POSIX (пропуск на win32): `prepareEndpointDir` на symlink, на каталоге с правами `0755` и на чужом uid возвращает `"unsafe"`.
  - Второй `HelperServer` на тот же endpoint при работающем первом: `start()` бросает `EndpointInUseError`.
  - POSIX: после удаления socket-файла watchdog (`watchdogMs: 50`) снова слушает, запрос проходит.
- [ ] **Step 2: Написать падающие тесты** для `runHelper` с фейковым `io`:
  - Первые 2 попытки `connect` падают с `ENOENT` или `ECONNREFUSED`, третья успешна. Результат — код 0, stdout содержит `"kind":"ExecCredential"`.
  - Если `connect` падает 31 с по `now()`, результат — код 1, stderr содержит `Freelens AKS connector is not running`.
  - Нет `FREELENS_AKS_NONCE` или `--cluster` — код 1.
  - Ответ `ok:false` — код 1, текст ошибки в stderr. Stdout пуст.
- [ ] **Step 3:** Запустить `pnpm vitest run src/main/helper-server.test.ts src/helper/index.test.ts`, ожидается FAIL.
- [ ] **Step 4:** Реализовать. Нижняя часть `src/helper/index.ts` вызывает `runHelper(process.argv.slice(2), process.env, realIo)` и `process.exit(code)`. Этот блок выполняется только при запуске файла как скрипта, а не при импорте в тесте: сравнить `import.meta.url` с `process.argv[1]`. Добавить флаг `--self-test`: печатает `ok`, код 0.
- [ ] **Step 5:** Запустить снова, ожидается PASS. Затем `pnpm build && ELECTRON_RUN_AS_NODE=1 node dist/helper.mjs --self-test` должен напечатать `ok`.
- [ ] **Step 6:** Commit `feat(helper): exec credential helper and local server`.

---

### Task 7: AuthService (MSAL)

**Files:**
- Create: `src/main/auth.ts`
- Test: `src/main/auth.test.ts`

**Interfaces:**
- Consumes: `SecretStore` (Task 5).
- Produces:

```ts
export const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
export const ARM_SCOPE = "https://management.azure.com/.default";
export const AKS_SCOPE = "6dae42f8-4368-4678-94ff-3960e28e3630/.default";
export class NeedsSignInError extends Error {
  accountId?: string;
  tenantId?: string;
}
export interface AccessToken {
  token: string;
  expiresOn: Date;
}
export interface AccountInfo {
  accountId: string;
  username: string;
  homeTenantId: string;
} // accountId = homeAccountId
export class AuthService {
  constructor(deps: {
    clientId: string;
    secrets: SecretStore;
    openBrowser: (url: string) => Promise<void>;
    getOrder: () => string[];
    setOrder: (ids: string[]) => void; // порядок входа, хранится в AksStore
    createApp?: (cfg: import("@azure/msal-node").Configuration) => import("@azure/msal-node").PublicClientApplication;
  });
  addAccount(): Promise<AccountInfo>; // interactive, prompt select_account, loopback
  signInTenant(accountId: string, tenantId: string): Promise<void>; // interactive, loginHint = username учётки
  accounts(): Promise<AccountInfo[]>; // в порядке входа
  getToken(scope: string, accountId: string, tenantId?: string): Promise<AccessToken>; // silent; interaction_required → NeedsSignInError
  signOut(accountId: string): Promise<{ last: boolean }>; // removeAccount; last → secrets.clearAll()
}
```

- [ ] **Step 1:** Уточнить API `@azure/msal-node` через context7: `acquireTokenInteractive({ scopes, openBrowser, successTemplate, errorTemplate })`, `acquireTokenSilent({ account, scopes, authority })`, `ICachePlugin` (`beforeCacheAccess` / `afterCacheAccess`, `cacheHasChanged`), класс `InteractionRequiredAuthError`.
- [ ] **Step 2: Написать падающие тесты** на фейковой `PublicClientApplication`, которую подставляет `createApp`:
  - Cache plugin: `afterCacheAccess` с `cacheHasChanged:true` вызывает `secrets.writeMsalCache` с результатом `serialize()`. `beforeCacheAccess` вызывает `deserialize` со значением из `readMsalCache`.
  - `getToken(AKS_SCOPE, "acc1", "t1")` вызывает `acquireTokenSilent` с аккаунтом `acc1` и `authority: "https://login.microsoftonline.com/t1"`, возвращает `expiresOn`.
  - `expiresOn: null` от MSAL → `expiresOn` = `now + 5 мин` (часы внедряются).
  - 4 параллельных `getToken`, каждый меняет кэш: `writeMsalCache` вызывается последовательно (фейк фиксирует, что вызовы не пересекаются), `readMsalCache` вызван один раз.
  - `InteractionRequiredAuthError` превращается в `NeedsSignInError` с `accountId: "acc1"` и `tenantId: "t1"`.
  - Если аккаунта `acc9` нет в кэше, `getToken` бросает `NeedsSignInError`.
  - Две учётки, `addAccount` дважды: `accounts()` возвращает обе в порядке входа, `acquireTokenInteractive` вызван с `prompt: "select_account"`.
  - `addAccount` для учётки, которая уже есть, не дублирует её в порядке.
  - `signOut("acc1")` при двух учётках: `removeAccount` вызван для `acc1`, `{ last: false }`, `clearAll` не вызван, `getToken(…, "acc2")` работает. Затем `signOut("acc2")` даёт `{ last: true }` и вызывает `clearAll`.
  - Если `secrets.isAvailable()` возвращает `false`, `addAccount` бросает `Error("Secure storage is unavailable")` и не вызывает `acquireTokenInteractive`.
- [ ] **Step 3:** Запустить `pnpm vitest run src/main/auth.test.ts`, ожидается FAIL.
- [ ] **Step 4:** Реализовать. Authority по умолчанию — `…/organizations`.
- [ ] **Step 5:** Запустить снова, ожидается PASS.
- [ ] **Step 6:** Commit `feat(auth): MSAL sign-in with Credentials-backed cache`.

---

### Task 8: CredentialBroker

**Files:**
- Create: `src/main/broker.ts`
- Test: `src/main/broker.test.ts`

**Interfaces:**
- Consumes: `AuthService.getToken` и `AKS_SCOPE` (Task 7), `ArmClient.listAdminCredential` (Task 3), `parseAksKubeconfig` (Task 4), `SecretStore` admin (Task 5), `selectAuthMode` и `selectServerKind` (Task 2), `ExecCredentialStatus` (Task 6).
- Produces:

```ts
export class CredentialBroker {
  constructor(deps: {
    auth: Pick<AuthService, "getToken">;
    armFor: (accountId: string) => Pick<ArmClient, "listAdminCredential">;
    secrets: SecretStore;
    getCluster: (key: string) => AksCluster | undefined;
    getOverrides: (key: string) => ClusterOverrides | undefined;
    onNeedsSignIn: (accountId: string, tenantId?: string) => void;
  });
  resolve(clusterKey: string): Promise<ExecCredentialStatus>;
  resetAdmin(clusterKey: string): Promise<void>;
}
```

- [ ] **Step 1: Написать падающие тесты:**
  - Entra: `resolve` возвращает `{ token, expirationTimestamp: expiresOn.toISOString() }`. `getToken` вызван с `(AKS_SCOPE, selectAccount(cluster), cluster.tenantId)`.
  - Entra, `accountIds:["a","b"]`, переопределение `accountId:"b"`: токен берётся у `b`.
  - Entra, `getToken` бросает `NeedsSignInError`: вызван `onNeedsSignIn(accountId, tenantId)`, `resolve` отклоняется с `"Sign in to Azure again in Freelens (AKS connector)"`.
  - `accountIds:[]` (учётка вышла): `resolve` отклоняется с `"No signed-in Azure account can reach this cluster"`.
  - Admin, кэш пуст: один вызов `armFor(selectAccount(cluster)).listAdminCredential` с `selectServerKind`, результат сохранён через `setAdmin`. Возвращаются `clientCertificateData` и `clientKeyData` в PEM и `token`. `expirationTimestamp` — `validTo` сертификата (`X509Certificate`).
  - Admin, кэш есть: `listAdminCredential` не вызывается.
  - Admin, сертификат в кэше истёк или истекает через 30 минут: ARM вызывается снова, кэш перезаписан.
  - Кластер без endpoint (`clusterInfo.error`): `resolve` отклоняется с `"No access to this cluster's configuration (listClusterUserCredential)"`. ARM не вызывается.
  - После `resetAdmin` следующий `resolve` снова зовёт ARM.
  - Режим `undefined`: `resolve` отклоняется с `"Cluster cannot be connected: no supported sign-in mode"`.
- [ ] **Step 2:** Запустить `pnpm vitest run src/main/broker.test.ts`, ожидается FAIL.
- [ ] **Step 3:** Реализовать.
- [ ] **Step 4:** Запустить снова, ожидается PASS.
- [ ] **Step 5:** Commit `feat(broker): resolve Entra and admin exec credentials`.

---

### Task 9: Store, DiscoveryService и AksCatalog

**Files:**
- Create: `src/common/store.ts`, `src/main/discovery.ts`, `src/main/catalog.ts`
- Modify: `test/freelens-extensions.ts` — добавить заглушку `Common.Catalog.KubernetesCluster`. Это класс, который хранит `metadata`, `spec` и `status`, имеет `getId()` и шпион `disconnect`.
- Test: `src/main/discovery.test.ts`, `src/main/catalog.test.ts`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces:

```ts
// store.ts
export interface AksStoreModel {
  clientId: string;
  concurrency: number;
  accountOrder: string[]; // homeAccountId в порядке входа (не секрет, в Credentials не кладётся)
  endpointId?: string; // 16 hex, общий для win32 и POSIX
  clusters: Record<string, AksCluster>; // последний список, пишется после каждого refresh
  overrides: Record<string, ClusterOverrides>;
  clusterInfo: Record<string, { endpoints: Partial<Record<ServerKind, ClusterEndpoint>>; error?: string }>;
  lastRefresh?: string;
}
export class AksStore extends Common.Store.ExtensionStore<AksStoreModel> {
  /* observable поля + fromStore/toJSON, как в шаблоне */
}

// discovery.ts
export interface TenantStatus {
  tenantId: string;
  displayName: string;
  state: "ok" | "needs-sign-in" | "error";
  error?: string;
}
export interface DiscoveryResult {
  clusters: AksCluster[]; // слиты по key, accountIds — объединение в порядке входа
  accounts: Array<{ accountId: string; username: string; tenants: TenantStatus[] }>;
}
export class DiscoveryService {
  constructor(deps: {
    accounts: () => Promise<AccountInfo[]>;
    armFor: (accountId: string) => ArmClient;
    clusterKey: (resourceId: string) => string;
    concurrency: number;
    getInfo: (key: string) => AksStoreModel["clusterInfo"][string] | undefined;
    setInfo: (key: string, v: AksStoreModel["clusterInfo"][string]) => void;
    getOverrides: (key: string) => ClusterOverrides | undefined;
  });
  refresh(): Promise<DiscoveryResult>;
  refreshClusterConfig(c: AksCluster): Promise<void>; // принудительно заново получить server/CA
}

// catalog.ts
export class AksCatalog {
  readonly entities: import("mobx").IObservableArray<Common.Catalog.KubernetesCluster>;
  constructor(deps: {
    writer: KubeconfigWriter;
    exec: () => Promise<ExecTarget>;
    usernameOf: (accountId: string) => string;
    getInfo: (key: string) => AksStoreModel["clusterInfo"][string] | undefined;
    getOverrides: (key: string) => ClusterOverrides | undefined;
    isConnected: (key: string) => boolean;
  });
  apply(clusters: AksCluster[]): Promise<void>; // добавить/обновить/удалить
  clear(): Promise<void>; // при выходе: disconnect + удалить всё
  find(key: string): AksCluster | undefined;
}
```

`isConnected(key)` строится в Task 10 на `Main.Catalog.getClusterById(key)?.status` (C5).

- [ ] **Step 1: Написать падающие тесты `discovery.test.ts`** на фейковом `ArmClient`:
  - 2 тенанта. Второй бросает `NeedsSignInError` на `listSubscriptions`. Результат: кластеры первого тенанта и `accounts[0].tenants[1].state === "needs-sign-in"`.
  - Две учётки `a` и `b`, каждая видит свой тенант: в результате кластеры обоих тенантов, `accountIds` у каждого — `["a"]` или `["b"]`.
  - Обе учётки видят один кластер (тот же resource ID): одна запись, `accountIds: ["a","b"]`. Вызов credential для него — один раз.
  - Учётка `a` целиком в `needs-sign-in`: кластеры учётки `b` в результате есть.
  - Подписка, где `listManagedClusters` бросает `ArmError(403)`, не мешает соседней подписке.
  - Два кластера `prod` в разных RG дают два элемента с разными `key`.
  - Для нового кластера `listUserCredential` вызывается ровно 1 раз и `setInfo` сохраняет `endpoints.public`. При втором `refresh()` с тем же store вызовов 0.
  - `listUserCredential` → 403, режим admin: вызван `listAdminCredential`, в `setInfo` попали только `endpoints` (проверить, что в сохранённом объекте нет `clientKeyData` и `token`).
  - Оба вызова credential → 403: `setInfo` с `error: "no access to cluster config"`.
  - Одновременно активно не больше `concurrency` вызовов credential: фейк считает пик.
  - `refreshClusterConfig` вызывает `listUserCredential` даже при заполненном кэше.
- [ ] **Step 2: Написать падающие тесты `catalog.test.ts`** с временным каталогом для `KubeconfigWriter`:
  - `apply([a, b])` создаёт 2 сущности: `metadata.uid === key`, `metadata.source === "azure-aks"`, `metadata.name === cluster.name`, метки из Global Constraints, `spec.kubeconfigPath` равен `writer.pathFor(...)`, `spec.kubeconfigContext === key`. Файлы существуют.
  - Повторный `apply([a, b])` не меняет `mtimeMs` файлов и не вызывает `disconnect`.
  - `apply([a])`, когда `b` подключён: у сущности `b` вызван `disconnect()`, затем сущность удалена из `entities`, затем удалён файл.
  - Кластер без `clusterInfo.endpoints` получает сущность с меткой `aks-auth: unavailable` и exec-kubeconfig с сервером `https://<fqdn>:443` без CA. Кластер с режимом `undefined` тоже получает метку `unavailable` и exec-kubeconfig со своим endpoint. Проверки `phase` и `enabled` не делаются: их выставляет хост.
  - Переопределение `server: "private"` у кластера с endpoint `public` и `privateFqdn` в ARM: файл переписан с сервером `https://<privateFqdn>:443` и тем же CA, без вызовов ARM.
  - `clear()` удаляет все сущности и файлы.
  - Выход из одной учётки (Review Focus 6): `apply` с результатом, где кластер `x` пропал (видела только вышедшая учётка), а у кластера `y` `accountIds` сменились с `["a","b"]` на `["b"]`. У `x` вызван `disconnect()`, сущность и файл удалены. `y` не отключён, его метка `azure-account` теперь UPN учётки `b`, файл не переписан (содержимое exec не зависит от учётки).
  - Метка `azure-account` берётся из `selectAccount` и имени учётки (новая зависимость `usernameOf: (accountId: string) => string`).
- [ ] **Step 3:** Запустить `pnpm vitest run src/main/discovery.test.ts src/main/catalog.test.ts`, ожидается FAIL.
- [ ] **Step 4:** Реализовать. Ограничение параллелизма — простой семафор в `discovery.ts`, без зависимостей.
- [ ] **Step 5:** Запустить снова, ожидается PASS.
- [ ] **Step 6:** Commit `feat(discovery): list AKS clusters across tenants into the catalog`.

---

### Task 10: Связка main с хостом

**Files:**
- Create: `src/common/ipc.ts`, `src/main/self-test.ts`
- Modify: `src/main/index.ts`
- Test: `src/main/self-test.test.ts`

**Interfaces:**
- Consumes: всё из Tasks 2–9.
- Produces (`src/common/ipc.ts`):

```ts
export const IPC = {
  status: "aks:status",
  addAccount: "aks:add-account",
  signInTenant: "aks:sign-in-tenant",
  signOut: "aks:sign-out" /* (accountId) */,
  refresh: "aks:refresh",
  refreshCluster: "aks:refresh-cluster",
  resetAdmin: "aks:reset-admin",
  setOverrides: "aks:set-overrides",
  statusChanged: "aks:status-changed",
} as const;
export interface AksStatus {
  storage: "available" | "unavailable";
  helper: "ok" | "failed";
  accounts: DiscoveryResult["accounts"];
  lastRefresh?: string;
  refreshing: boolean;
  error?: string;
}
```

- `src/main/self-test.ts`: `export async function selfTestHelper(execPath: string, helperPath: string, spawn = child_process.spawn): Promise<boolean>`. Запускает `execPath helperPath --self-test` с env `{...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: ""}`, таймаут 10 с.
- `src/main/self-test.ts`: `export async function installHelper(src: string, dest: string): Promise<boolean>` — копирует `dist/helper.mjs` в `<folder>/bin/helper.mjs` через temp и rename, только если байты отличаются; возвращает `true`, если файл изменился. Возвращает `true` только для stdout `ok` и кода 0.

- [ ] **Step 1: Написать падающий тест `self-test.test.ts`** с фейковым `spawn`: `ok` и код 0 дают `true`; код 9 даёт `false`; таймаут даёт `false`; env содержит `SystemRoot`/`PATH` из `process.env` и `NODE_OPTIONS: ""`. `installHelper` во временном каталоге: первая установка даёт `true`, повтор с теми же байтами даёт `false` и не меняет `mtimeMs`.
- [ ] **Step 2:** Запустить `pnpm vitest run src/main/self-test.test.ts`, ожидается FAIL. Реализовать. Запустить снова, ожидается PASS.
- [ ] **Step 3:** Реализовать `AksMain.onActivate` в таком порядке:
  1. `secrets = new SecretStore(Common.Credentials.forExtension(this))`. `folder = await this.getExtensionFileFolder()`. Загрузить `AksStore`. Если `secrets.isAvailable()` возвращает `false`, пропустить шаги 3–5, но зарегистрировать IPC (шаг 6) со статусом `storage: "unavailable"`.
  2. `helperPath = <folder>/bin/helper.mjs`. Вызвать `installHelper(join(import.meta.dirname, "helper.mjs"), helperPath)`, затем `selfTestHelper(process.execPath, helperPath)`.
  3. Endpoint: при отсутствии `store.endpointId` создать его (8 байт hex) и сохранить. На POSIX вызвать `prepareEndpointDir`; результат `"unsafe"` → новый `endpointId`. Затем `HelperServer.start()` с `getNonce` из `secrets.getOrCreateNonce()`; значение получить заранее и обновлять при `rotateNonce`. `EndpointInUseError` → новый `endpointId`, повторить один раз, затем переписать все kubeconfig (шаг 5) и отразить событие в статусе.
  4. `this.addCatalogSource("clusters", catalog.entities)`.
  5. Переписать kubeconfig всех известных кластеров (`catalog.apply(Object.values(store.clusters))`). Если `accounts()` не пуст, выполнить `refresh()` без интерактива. `armFor(accountId)` создаёт и кэширует `ArmClient` с `getToken: t => auth.getToken(ARM_SCOPE, accountId, t)`.
  6. Зарегистрировать обработчики `Main.Ipc` для каналов `IPC`. При каждом изменении статуса рассылать `statusChanged`.
     - `addAccount`: `auth.addAccount()`, затем `refresh()`.
     - `signInTenant(accountId, tenantId)`: `auth.signInTenant`, затем `refresh()`.
     - `signOut(accountId)`: сначала `auth.signOut(accountId)`.
       - Если результат `last`: `catalog.clear()`, затем `secrets.rotateNonce()`; новый nonce сразу передаётся серверу.
       - Иначе: `refresh()`, затем `catalog.apply`. После этого удалить admin-кэш (`secrets.deleteAdmin`) у кластеров, которые пропали из списка. - `setOverrides`: сохранить в store, затем `catalog.apply` для этого кластера (файл перепишется, если сменился сервер). Вызовов ARM нет. - `resetAdmin`: `broker.resetAdmin`. В ответе UI получает текст «takes effect after reconnect». - `refreshCluster`: `broker.resetAdmin`, затем `discovery.refreshClusterConfig`, затем `catalog.apply`. - Каждый `refresh()` сохраняет `store.clusters`.
  7. Браузер для входа открывать через `shell.openExternal` из `electron` (main-бандл держит `electron` внешним).
  8. `onDeactivate`: `HelperServer.stop()`, снять обработчики IPC и источник каталога. Kubeconfig-файлы не удалять: подключённые кластеры должны пережить перезагрузку плагина.
- [ ] **Step 3a:** Вынести обработчики IPC в функцию `createHandlers(deps)` в `src/main/handlers.ts` и проверить тестом `src/main/handlers.test.ts` на фейках:
  - `refreshCluster` вызывает `resetAdmin` раньше `refreshClusterConfig`;
  - `signOut` последней учётки вызывает `catalog.clear`, затем `rotateNonce`;
  - `setOverrides` не вызывает ARM.
- [ ] **Step 4:** Запустить `pnpm build && pnpm type:check && pnpm test`, всё зелёное.
- [ ] **Step 5:** Ручная проверка в Freelens с установкой из папки. В логе main нет ошибок активации. Self-test возвращает `ok`. Hot reload после `pnpm dev` не оставляет второй сервер: второй `listen` на тот же pipe не падает с `EADDRINUSE`.
- [ ] **Step 6:** Commit `feat(main): wire services into the Freelens host`.

---

### Task 11: Renderer — Preferences, меню, вкладка «Azure»

**Files:**
- Create: `src/renderer/preferences.tsx`, `src/renderer/azure-settings.tsx`, `src/renderer/context-menu.ts`
- Modify: `src/renderer/index.tsx`, `test/freelens-extensions.ts` (заглушки, которые нужны тестам)
- Test: `src/renderer/context-menu.test.ts`, `src/renderer/preferences.test.tsx`, `src/renderer/azure-settings.test.tsx`

**Interfaces:**
- Consumes: `IPC` и `AksStatus` (Task 10), `availableModes` и `selectServerKind` (Task 2), `AksStore` (Task 9).
- Produces:

```ts
// context-menu.ts
export interface MenuDeps {
  navigate: (path: string) => void;
  resetAdmin: (key: string) => Promise<void>;
}
export function aksMenuItems(
  entity: { getId(): string; metadata: { source?: string; labels: Record<string, string> } },
  deps: MenuDeps,
): Array<{ title: string; icon: string; onClick: () => void }>;
export function registerContextMenu(deps: MenuDeps): () => void; // возвращает disposer (off обработчика)
```

- [ ] **Step 1: Написать падающие тесты:**
  - `aksMenuItems` для `source: "local"` возвращает `[]`.
  - Для `source: "azure-aks"` с `aks-auth: "entra"` возвращает один пункт `Settings`, который вызывает `navigate("/entity/<id>/settings")`.
  - С `aks-auth: "admin"` к нему добавляется `Reset admin credentials`, который вызывает `resetAdmin(id)`.
  - `preferences.test.tsx`:
    - при `storage: "unavailable"` кнопки `Add account` нет и показан текст с `--password-store`;
    - при двух учётках — две строки, у каждой свой `Sign out`, который вызывает IPC `signOut(accountId)`; есть `Add account` и `Refresh`;
    - тенант со `state: "needs-sign-in"` показан под своей учёткой с кнопкой `Sign in to tenant`, она вызывает `signInTenant(accountId, tenantId)`.
  - `azure-settings.test.tsx`: для кластера с двумя режимами есть переключатель `Entra ID / Admin`, его изменение вызывает IPC `setOverrides`. Для кластера с одним режимом переключателя нет. Если у кластера есть и `fqdn`, и `privateFqdn`, есть переключатель `Public / Private API server`, он вызывает `setOverrides({ server })`. При `accountIds.length > 1` есть выбор `Account` (UPN), он вызывает `setOverrides({ accountId })`. При одной учётке выбора нет. Кнопка `Refresh cluster config` вызывает `refreshCluster`. На вкладке показаны тенант, подписка, RG, регион, версия, power state.
- [ ] **Step 2:** Запустить `pnpm vitest run src/renderer`, ожидается FAIL.
- [ ] **Step 3:** Реализовать:
  - `AksRenderer.appPreferences` — вкладка `Azure AKS` с компонентом `preferences.tsx` и полем client ID.
  - `entitySettings` — вкладка `{ apiVersions: ["entity.k8slens.dev/v1alpha1"], kind: "KubernetesCluster", source: "azure-aks", title: "Azure", components: { View } }`.
  - `onActivate` — `registerContextMenu` через `Renderer.Catalog.catalogCategories.getForGroupKind("entity.k8slens.dev", "KubernetesCluster")?.on("contextMenuOpen", …)`. Disposer вызывается в `onDeactivate`.
  - Навигация в настройки — API навигации renderer хоста (`Renderer.Navigation`). Проверить по `docs/extensions/migrating-from-v1.md`, раздел «v1→v2 rename table».
  - Уведомление «Sign in to Azure again» по `statusChanged` с тенантом в `needs-sign-in` — через уведомления хоста (`Renderer.Component.Notifications`).
- [ ] **Step 4:** Запустить `pnpm vitest run src/renderer && pnpm type:check && pnpm biome:check`, всё зелёное.
- [ ] **Step 5:** Commit `feat(renderer): preferences, cluster menu and Azure settings tab`.

---

### Task 12: Приёмка на реальном тенанте и документация (macOS)

Задача выполняется на маке пользователя: там доступ к Azure и кластерам. Перед ней ветка запушена (только по отдельному разрешению пользователя), на маке выполнены `git clone`, `pnpm install` и `pnpm test` — зелёные, включая POSIX-тесты, которые на Windows пропускались. `<getExtensionFileFolder>` и `<userData>` на macOS лежат в `~/Library/Application Support/Freelens/…`; точный путь взять из лога плагина.

**Files:**
- Modify: `README.md` (установка из папки и tarball, вход, режимы, где лежат файлы, модель угроз — кратко, со ссылкой на спецификацию)
- Create: `docs/acceptance/2026-11-XX-manual.md` (результаты ручной проверки, без имён тенантов и кластеров)

- [ ] **Step 1:** Запустить `pnpm build`, установить плагин из папки и войти через браузер. Ожидается, что в Preferences виден аккаунт, а в каталоге есть кластеры с метками.
- [ ] **Step 2:** Подключить кластер в режиме Entra (Azure RBAC). Открыть Pods. Держать открытым больше 65 минут: токен обновляется без ошибок (Review Focus 1).
- [ ] **Step 3:** Подключить кластер в режиме admin. Открыть Pods.
- [ ] **Step 4: Проверка «нет секретов на диске».** Выполнить `rg -l "client-key-data|client-certificate-data|BEGIN RSA PRIVATE|BEGIN EC PRIVATE|refresh_token|\"secret\"" <getExtensionFileFolder> ~/.kube <userData>/lens-local-storage <userData>/*.json`. Ожидается пустой вывод.
- [ ] **Step 5:** Перезапустить Freelens при подключённом кластере. Он переподключается (Review Focus 2). Нажать Refresh при подключённом кластере: соединение не рвётся (Review Focus 5).
- [ ] **Step 4a:** Если есть кластер без прав на `listClusterUserCredential`: «Connect» показывает текст помощника `No access to this cluster's configuration…`, а не ошибку TLS. Если показывается ошибка TLS, записать это в отчёт приёмки как дефект для исправления.
- [ ] **Step 5a:** Добавить вторую учётку в другом тенанте. Кластеры обоих тенантов видны, метка `azure-account` верная. Выйти из второй учётки: её кластеры исчезли, кластеры первой подключаются без повторного входа (Review Focus 6).
- [ ] **Step 6:** Выполнить «Sign out» у последней учётки. Кластеры пропали из каталога, файлы `kubeconfigs/` удалены, `Credentials` пусты (видно по `keys()` через лог отладки или по отсутствию повторного входа без браузера).
- [ ] **Step 7:** Запустить `pnpm pack:dev` и установить tarball в чистый профиль Freelens. Повторить шаги 1 и 2.
- [ ] **Step 8:** Убедиться, что в Keychain есть запись Electron safe storage Freelens. На Windows-машине разработчика проверить без входа в Azure: плагин ставится из папки, self-test помощника проходит, вкладка Preferences показывает `Add account`.
- [ ] **Step 9:** Commit `docs: usage and manual acceptance results`.
