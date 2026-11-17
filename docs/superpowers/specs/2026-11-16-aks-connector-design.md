# Freelens AKS Connector — дизайн

Дата: 2026-11-16. Репозиторий: `eyescreamxd/freelens-aks-extension` (приватный).

## 1. Зачем

Сейчас, чтобы открыть AKS-кластер во Freelens, нужно вручную выполнить
`az login`, затем `az aks get-credentials` (с `--admin` или без него) для каждого
кластера и потом следить, чтобы kubeconfig не устарел. Admin-креды при этом лежат
открытым текстом в `~/.kube/config`.

Плагин делает это одним входом в Azure:

1. Пользователь входит в Entra ID через системный браузер (с MFA).
2. Плагин показывает в каталоге Freelens все AKS-кластеры, доступные пользователю,
   во всех тенантах и подписках, с метаданными.
3. Клик по кластеру подключает к нему. Креды получаются **в момент подключения**,
   а не при построении списка.
4. Список можно обновить.
5. Секреты хранятся зашифрованными средствами ОС: DPAPI на Windows, Keychain на
   macOS (libsecret/KWallet на Linux), через `Common.Credentials` Freelens.

## 2. Цели, не-цели, анти-цели

**Цели**

- Вход в Entra ID без регистрации своего приложения.
- Обнаружение кластеров: все тенанты → все подписки → все `managedClusters`.
- Два режима подключения: Entra (Kubernetes RBAC или Azure RBAC поверх Entra) и
  `--admin` (локальные учётки). Режим выбирается автоматически, Entra приоритетнее.
- Ленивая выдача кредов при подключении через exec credential plugin.
- Ни одного секрета открытым текстом на диске: ни токенов, ни admin-сертификатов.
- Обновление списка вручную и при старте.
- Разработка с установкой плагина из локальной папки и hot reload; проверка
  установки tarball.

**Не-цели**

- Изменение кластеров, node pools, RBAC-назначений; любые записи в Azure.
- Облака Azure China / US Gov.
- Публикация плагина в каталог расширений Freelens.
- Отдельная поддержка Linux: должен работать, но не проверяется как основная платформа.
- Работа kubeconfig плагина вне запущенного Freelens (например, `kubectl` из внешнего
  терминала). Терминал внутри Freelens работает, потому что идёт через прокси Freelens.
- Доступ к private-кластерам без сетевой связности (VPN — забота пользователя);
  плагин только помечает такие кластеры.

**Анти-цели** (провал, даже если «работает»)

- Admin-креды или refresh token, записанные на диск открытым текстом, хотя бы временно.
- Требование установить `az` CLI или `kubelogin`.
- Требование регистрировать приложение в Entra или получать consent администратора.
- Подключение или запуск входа без явного действия пользователя.
- Изменение кода Freelens ради плагина.

## 3. Ограничения платформы (проверено в коде Freelens)

- Freelens подключается к кластеру только через **файл** kubeconfig:
  `freelens-k8s-proxy` запускается с `--kubeconfig <path>`
  (`packages/core/src/main/freelens-k8s-proxy/create-freelens-k8s-proxy.injectable.ts`),
  файл также читают `common/cluster/load-kubeconfig.injectable.ts` и
  `features/cluster/connections/main/api-url.injectable.ts`. Значит, файл должен
  существовать до подключения и не может содержать секретов — секреты отдаёт exec plugin.
- Плагин добавляет кластеры через `Main.LensExtension.addCatalogSource` с сущностями
  `Common.Catalog.KubernetesCluster` (`spec.kubeconfigPath`, `spec.kubeconfigContext`);
  `ClusterManager.syncClustersFromCatalog` подхватывает сущности любого источника.
- Хранилище секретов — `Common.Credentials.forExtension(this)` (контракт C5,
  `docs/extensions/api.md`): значения шифруются `safeStorage`, ключ 1–128 символов
  `[A-Za-z0-9._-]` в открытом виде, значение — строка до 64 KiB. При отсутствии
  хранилища ОС `isAvailable()` = `false`, fallback в открытый текст запрещён.
- Нативные модули (`.node`) запрещены (`docs/extensions/binaries.md`); разрешены
  JS-бандл и исполняемые файлы, запускаемые из main через `child_process`.
- Main entry point — ESM, иначе hot reload не работает.
- DPAPI/Keychain защищают от других учёток ОС и от копии диска, но не от процессов
  того же пользователя (C5, «Not guaranteed»). Это принятая модель угроз.

## 4. Подходы

| | Суть | Плюсы | Минусы |
|---|---|---|---|
| **A. Свой exec-помощник (выбран)** | kubeconfig без секретов + `exec` нашего помощника; помощник по локальному IPC спрашивает main-часть плагина; та берёт токен Entra через MSAL или admin-креды через ARM | нет секретов на диске в обоих режимах; креды лениво; нет `az`/`kubelogin` | больше всего кода; запуск помощника через `ELECTRON_RUN_AS_NODE` не входит в контракт Freelens |
| B. `az` CLI + `kubelogin` | `az login`, `az aks list`, `get-credentials --file`; admin-файл создаётся при подключении и удаляется после | просто | внешние утилиты; admin-сертификат открыт на диске, пока кластер подключён; гонка с прокси; `az` на macOS не шифрует кэш |
| C. Гибрид | MSAL для входа и списка, `kubelogin` для Entra, admin как в B | — | минусы обоих |

Пользователь выбрал **A**.

## 5. Решения пользователя

- Подход A.
- Список кластеров — сразу после входа; креды — по факту подключения.
- Метаданные в списке, включая режим подключения; Azure RBAC / Entra приоритетнее admin.
- Без регистрации приложения: client ID по умолчанию — публичный client ID Azure CLI
  `04b07795-8ddb-461a-bbee-02f9e1bf7b46`; в настройках плагина можно задать свой.
  Принятые риски: Microsoft не поддерживает чужое использование своих client ID и может
  изменить правила; в журнале входов Entra вход виден как «Microsoft Azure CLI»;
  Conditional Access против Azure CLI блокирует и плагин.
- Разработка и тест — установка из локальной папки.
- Несколько учёток Entra одновременно (разные учётки — разные тенанты).
- Сервер и CA получаются через `listClusterUserCredential` один раз на кластер
  (при первом обнаружении и по «Обновить конфиг кластера»), а не при каждом обновлении.

## 6. Дизайн

### 6.1 Компоненты

```
renderer (UI)  ──Renderer.Ipc/Main.Ipc──►  main (плагин)
                                           ├─ AuthService      MSAL, кэш в Credentials
                                           ├─ DiscoveryService ARM: tenants/subscriptions/managedClusters
                                           ├─ KubeconfigWriter файлы без секретов
                                           ├─ CatalogSource    observable KubernetesCluster[]
                                           ├─ CredentialBroker токен Entra / admin-креды, кэш admin
                                           └─ HelperServer     named pipe / unix socket
freelens-k8s-proxy ──exec──► helper.js ──IPC──► HelperServer
```

### 6.2 Вход (AuthService)

- `@azure/msal-node` (чистый JS, бандлится), `PublicClientApplication`,
  authority `https://login.microsoftonline.com/organizations`.
- `acquireTokenInteractive` с loopback redirect (`http://localhost`), браузер открывается
  через API Freelens/Electron для внешних ссылок.
- Scopes: ARM `https://management.azure.com/.default`; AKS
  `6dae42f8-4368-4678-94ff-3960e28e3630/.default`.
- *(решение пользователя)* **Несколько учёток** (разные учётки — разные тенанты): «Add account»
  добавляет учётку (`prompt: "select_account"`), все учётки живут в одном кэше MSAL;
  у каждой свой «Sign out». Обнаружение идёт по каждой учётке. Кластер, видимый из
  нескольких учёток, показывается один раз (ключ — resource ID); учётка для подключения
  выбирается во вкладке «Azure», по умолчанию — первая по порядку входа. Выход из учётки
  убирает кластеры, видимые только через неё (с отключением и удалением admin-кэша);
  кластеры, видимые и через другую учётку, остаются и переходят на неё.
  Метка каталога `azure-account` — имя учётки (UPN). Ключи `Credentials` не содержат
  ни UPN, ни `homeAccountId`.
- Мульти-тенант внутри учётки: после входа — `GET /tenants`; для каждого тенанта
  `acquireTokenSilent` с authority тенанта. Если тенант требует интерактива (MFA, CA),
  он помечается «нужен вход» и входит по отдельной кнопке, без автоматического окна.
- Кэш MSAL сохраняется через `ICachePlugin` в `Credentials`. Если сериализованный
  кэш больше 64 KiB, он делится на части под ключами `msal.cache.0..N` + `msal.cache.count`
  (точная схема — решение исполнителя). Ключи не содержат имён пользователей и тенантов.
  Части считаются в байтах UTF-8 (имена тенантов бывают кириллицей). Записи сериализуются:
  кэш читается один раз, записи идут цепочкой, порядок — части, count, удаление хвоста;
  нечитаемый кэш = пустой (повторный вход). Параллельные запросы токенов при обновлении
  иначе портили бы кэш.
- Выход из последней учётки: удаление всех ключей плагина в `Credentials`, всех kubeconfig
  плагина, очистка источника каталога, перевыпуск nonce.
- `Credentials.isAvailable() === false` → вход не предлагается, UI объясняет причину
  (для Linux — подсказка про `--password-store`), токены в памяти не сохраняются.

### 6.3 Обнаружение (DiscoveryService)

- Для каждого тенанта: `GET /subscriptions`, затем
  `GET /subscriptions/{id}/providers/Microsoft.ContainerService/managedClusters`
  с пагинацией `nextLink`. Через `fetch`/`undici` с таймаутами и ограниченными повторами
  на 429/5xx с учётом `Retry-After`. Ошибка одной подписки не роняет весь список.
- Метаданные кластера (из свойств ARM): тенант, подписка, resource group, регион,
  версия Kubernetes, `powerState`, `aadProfile.managed`, `aadProfile.enableAzureRBAC`,
  `disableLocalAccounts`, `apiServerAccessProfile.enablePrivateCluster`, FQDN.
- Режим подключения:
  - `aadProfile.managed === true` → **entra** (с пометкой «Azure RBAC», если `enableAzureRBAC`).
  - Legacy AAD (`aadProfile` есть, `managed !== true`): токен для `6dae42f8…` не подходит →
    только **admin**, если локальные учётки разрешены, иначе «подключение невозможно».
  - Managed Entra отсутствует и локальные учётки разрешены → **admin**.
  - Managed Entra и локальные учётки разрешены → по умолчанию **entra**; у кластера
    можно вручную переключить на admin (выбор хранится в `ExtensionStore` — не секрет).
  - `disableLocalAccounts` и нет managed Entra → «подключение невозможно».
  - «Подключение невозможно» и «нет доступа к конфигу»: кластер виден с меткой
    `aks-auth: unavailable`, при подключении помощник печатает причину. Показать кластер
    отключённым нельзя: хост всегда выставляет `status.enabled = true`
    (`main/cluster/manager.ts`, `updateEntityStatus`). Поэтому у каждой сущности есть
    exec-kubeconfig; без кэшированного endpoint сервер — `https://<ARM fqdn>:443` без CA.
- Список кластеров сохраняется в `ExtensionStore` после каждого обновления: при старте
  каталог, брокер и вкладка «Azure» работают сразу, до сетевого обновления.
- Сервер и CA *(решение пользователя: один раз на кластер)*: CA нет в свойствах ARM,
  поэтому `listClusterUserCredential` вызывается **один раз** — при первом обнаружении
  кластера — и повторно только по действию «Обновить конфиг кластера». Из ответа берутся
  только `server` и `certificate-authority-data` (не секреты) и кэшируются в
  `ExtensionStore`; остальное (для кластеров без Entra — сертификат clusterUser)
  отбрасывается в памяти и не пишется на диск. Обычное обновление списка этот вызов не делает.
  Принятые следствия: запись в Activity Log по каждому новому кластеру; пользователь без
  `…/listClusterUserCredential/action` (только Reader) видит кластер с пометкой «нет доступа
  к конфигу». Если права на user credential нет, но есть на admin и режим admin —
  `listClusterAdminCredential` с тем же отбрасыванием секретов. Параллелизм вызовов
  ограничен (например, 4) — значение решает исполнитель.
- Обновление: при старте (если есть валидная сессия, без интерактива) и по кнопке
  «Обновить». Пропавшие кластеры удаляются из каталога вместе с kubeconfig;
  кэш admin-кредов обновлённого кластера сбрасывается.

### 6.4 Kubeconfig (KubeconfigWriter)

- Один файл на кластер в каталоге данных плагина; на POSIX права `0600`, каталог `0700`;
  на Windows — каталог в профиле пользователя.
- Содержимое: cluster (`server`, `certificate-authority-data`), context, user с

  ```yaml
  exec:
    apiVersion: client.authentication.k8s.io/v1
    command: <process.execPath Freelens>
    args: [<данные плагина>/bin/helper.js, --cluster, <clusterKey>]
    env:
      - { name: ELECTRON_RUN_AS_NODE, value: "1" }
      - { name: NODE_OPTIONS, value: "" }   # прокси передаёт весь env Freelens
      - { name: FREELENS_AKS_ENDPOINT, value: <pipe/socket> }
      - { name: FREELENS_AKS_NONCE, value: <nonce сессии> }
    interactiveMode: Never
    provideClusterInfo: false
  ```

- Имена cluster, context и user и `current-context` равны `clusterKey`.
- `helper.js` при активации копируется в стабильный `<данные плагина>/bin/helper.js`
  (только если байты изменились): каталог установки tarball содержит версию и удаляется
  при обновлении плагина, а подключённые кластеры должны пережить обновление.
- Файлы перезаписываются при каждой активации плагина (путь к Freelens и плагину,
  endpoint и nonce могут измениться) — атомарно (temp + rename), только при изменении содержимого.
- ID сущности каталога стабилен: производная от ARM resource ID (например, sha256),
  чтобы настройки Freelens для кластера сохранялись между обновлениями.
- *(решение координатора)* Адрес сервера по умолчанию — публичный FQDN, если он есть;
  у private-кластера без публичного FQDN — private FQDN. Это отличается от `az aks
  get-credentials`, который для private-кластера берёт private FQDN (публичный — с
  `--public-fqdn`): публичный адрес работает без VPN и private DNS. Во вкладке «Azure»
  можно переключить public/private, выбор в `ExtensionStore`. Сервер другого вида строится
  из `fqdn`/`privateFQDN` ARM с тем же CA, без повторного вызова credential.
- *(решение координатора)* Кластеры, уже добавленные пользователем из `~/.kube/config`,
  плагин не трогает: дубли допустимы, чужие файлы не изменяются.
- Удаление пропавшего кластера (проверено по коду хоста). Встроенная синхронизация
  kubeconfig (`main/catalog-sources/kubeconfig-sync/compute-diff.injectable.ts`) при
  исчезновении контекста отключает кластер и убирает сущность, а запись `Cluster`
  остаётся в `clustersState` и в сохранённом хранилище кластеров невидимой: каталог
  показывает только сущности. Удалить запись хранилища через API плагина нельзя
  (`deleteClusterChannel` в API не входит). Плагин делает так же, как хост:
  `entity.disconnect()` для подключённого или подключающегося кластера → удаление
  сущности из источника → удаление kubeconfig-файла. Оставшаяся невидимая запись
  безвредна; если кластер вернётся, стабильный ID подхватит её вместе с настройками.
- Каталог файлов: `<данные плагина>/kubeconfigs/<tenantId>/<sha256(resourceId)>.yaml`.
  Папка по ID тенанта (GUID: безопасные символы, не меняется при переименовании
  организации); имя файла — хеш ARM resource ID (имена кластеров повторяются между
  resource group). Читаемые имена тенанта, подписки и кластера — в метках каталога.
  Файлы плагина не попадают в `~/.kube` и в каталог синхронизации kubeconfig Freelens.
- *(решение пользователя)* `metadata.source = "azure-aks"`. Следствия по коду хоста:
  - пункт «Settings» хост добавляет только для `source` пустого или `"local"`
    (`common/catalog-entities/kubernetes-cluster.ts`), поэтому плагин добавляет свой пункт
    «Settings» через `Renderer.Catalog.catalogCategories.getForGroupKind("entity.k8slens.dev",
    "KubernetesCluster").on("contextMenuOpen", …)` только для своих сущностей; он открывает
    `/entity/<id>/settings`. Обработчик снимается в `onDeactivate`;
  - на странице настроек работают вкладки хоста Metrics, Namespace, Node Shell, Proxy,
    Terminal; вкладки General (имя, иконка, цвет) нет — имя приходит из Azure;
  - плагин регистрирует вкладку «Azure» через `entitySettings` с `source: "azure-aks"`:
    учётка (если кластер виден из нескольких), тенант, подписка, RG, регион, режим Entra/admin, public/private FQDN,
    «Обновить конфиг кластера», «Сбросить admin-креды»;
  - пункта «Remove» хоста нет (он только для `local`) — составом списка управляет Azure.
  - Отвергнуто: `source: "local"` (хостовый «Remove» правит kubeconfig и удаляет запись,
    плагин возвращает кластер при обновлении; нельзя отличить в колонке Source) и PR во
    Freelens (выйдет только с релизом; можно сделать позже дополнительно).

### 6.5 Помощник и брокер кредов

- `helper.js` — отдельная точка входа бандла, без зависимостей от Freelens. Читает
  аргументы и env, подключается к endpoint, отправляет `{nonce, clusterKey}`,
  печатает в stdout `ExecCredential` (`client.authentication.k8s.io/v1`), код 0.
  При ошибке — понятное сообщение в stderr и ненулевой код; таймаут ответа ~60 с.
- HelperServer: named pipe на Windows (`\\.\pipe\freelens-aks-<endpointId>`), unix socket
  `<base>/flaks-<endpointId>/s.sock` на macOS/Linux, где `<base>` — `$XDG_RUNTIME_DIR`
  (Linux, если задан) или `os.tmpdir()`. Каталог данных плагина не подходит: он заканчивается
  64-символьным хешем, и путь превышает лимит `sun_path` (104 байта на macOS). Каталог
  создаётся `0700` и проверяется `lstat` (не symlink, свой uid, `0700`), путь длиннее
  100 байт отклоняется. Watchdog раз в 5 минут восстанавливает socket, если его удалил
  очиститель temp. Запрос без верного nonce или с неизвестным `clusterKey` отклоняется.
  Nonce нужен, потому что ACL named pipe по умолчанию даёт чтение Everyone.
- Занятый endpoint (`EADDRINUSE`; libuv создаёт первый экземпляр pipe с
  `FILE_FLAG_FIRST_PIPE_INSTANCE`) → новый `endpointId`, перезапись kubeconfig, событие в
  статусе. Захват имени pipe до старта Freelens даёт только отказ в обслуживании или
  подставной credential без MITM (сервер и CA — из kubeconfig); HMAC-рукопожатие не
  требуется в рамках модели угроз п. 3.
- *(решение координатора)* Endpoint и nonce **стабильны между активациями**: создаются
  один раз, nonce хранится в `Credentials`, имя endpoint — в `ExtensionStore`. Так прокси,
  запущенный до перезагрузки плагина (hot reload, disable/enable, автоподключение при
  старте Freelens раньше активации плагина), продолжает получать токены. Помощник при
  недоступном endpoint повторяет подключение до ~30 с, затем падает с понятной ошибкой.
  Nonce лежит в kubeconfig открытым текстом: он даёт доступ к брокеру только процессам
  того же пользователя, что совпадает с принятой моделью угроз (п. 3); секретом в смысле
  анти-целей он не считается. «Выйти» перевыпускает nonce.
- CredentialBroker:
  - **entra**: `acquireTokenSilent` (AKS scope, authority тенанта кластера) →
    `status.token` + `expirationTimestamp` (если MSAL вернул `expiresOn: null` — now + 5 мин). Если нужен интерактив — ошибка
    «войдите заново» и уведомление в UI; помощник интерактив не запускает.
  - **admin**: если в кэше `Credentials` нет кредов кластера — `listClusterAdminCredential`;
    сохранить в `Credentials` (ключ `admin.<sha256(resourceId)>`); вернуть
    `clientCertificateData`/`clientKeyData` и/или `token` из admin kubeconfig.
    `expirationTimestamp` — из срока сертификата, если он доступен. Кэш, который истёк или
    истекает в течение часа, считается отсутствующим (иначе client-go бесконечно получал бы
    тот же просроченный сертификат).
  - Брокер не видит ответов API-сервера (их видит client-go в прокси). client-go при 401
    вызывает помощника снова, но брокер отдаст тот же кэш: автоматического сброса по
    401/403 нет, эвристик по времени тоже. После `az aks rotate-certs` меняется и CA, поэтому
    TLS падает раньше 401, и восстановление всё равно идёт через «Обновить конфиг кластера»,
    который сбрасывает и admin-кэш. Отдельно — «Сбросить admin-креды». Оба вступают в силу
    после переподключения (UI так и говорит).
- Запуск через `ELECTRON_RUN_AS_NODE`: сейчас fuse RunAsNode во Freelens не отключён,
  но это не контракт. При активации плагин проверяет запуск помощника (`--self-test`)
  и при неудаче показывает ошибку. Запасной путь (вне текущего объёма) — собственный
  исполняемый файл помощника на 6 платформ.

### 6.6 UI (renderer)

- Вкладка Preferences «Azure AKS»: список учёток, у каждой — тенанты со статусом
  (ok / нужен повторный вход / ошибка) и «Sign out»; кнопки «Add account», «Refresh»;
  время последнего обновления; client ID.
- Кластеры — в стандартном каталоге Freelens (категория Kubernetes Clusters), с метками:
  `azure-account`, `azure-tenant`, `azure-subscription`, `azure-resource-group`, `azure-region`,
  `aks-auth: entra|entra-azure-rbac|admin`, `aks-private`, `aks-power-state`.
  Источник сущности `azure-aks`.
- В меню сущности кластера: «Settings» (свой, см. п. 6.4), «Сбросить admin-креды».
  Переключатели режима и FQDN — во вкладке «Azure» страницы настроек.
- Настройки плагина: client ID (по умолчанию Azure CLI), параллелизм обновления.

### 6.7 Ошибки и безопасность

- Логи и ошибки не содержат токенов, сертификатов, ключей и nonce.
- Содержимое ответов ARM — данные; ссылки из них не открываются автоматически.
- Остановленный кластер (`powerState=Stopped`) и private-кластер помечаются,
  подключение не блокируется (может работать через VPN).

## 7. Проверка

- Unit-тесты (Vitest из шаблона): выбор режима по метаданным; генерация kubeconfig
  (нет секретов, верный exec); протокол помощника (nonce, неизвестный кластер, таймаут);
  брокер (кэш admin, перезапрос при истечении, сброс по «Обновить конфиг кластера»);
  разбиение кэша MSAL под лимит 64 KiB в байтах UTF-8 и сериализация записей;
  обнаружение с пагинацией, 429 и частичными отказами — на фейковом `fetch`.
- Проверка «нет секретов на диске»: после подключения в обоих режимах поиск по каталогу
  данных плагина и `~/.kube` на `client-key-data`, `token`, refresh token.
- Ручная проверка на реальном тенанте: вход, список, подключение Entra-кластера,
  подключение admin-кластера, обновление, выход, повторный запуск Freelens.
  *(решение пользователя)* Живая проверка — на **macOS** (там доступ к Azure и кластерам;
  Keychain). Разработка и офлайн-тесты — на Windows (named pipe, DPAPI-путь `Credentials`);
  на Windows живой вход в Azure не выполняется. CI гоняет `pnpm test` на `macos-latest` и
  `windows-latest`, чтобы POSIX-ветки (права `0600`/`0700`, unix socket) и Windows-ветки
  проверялись на каждом коммите.
- Установка из папки (hot reload) и установка tarball.

## 8. Что оставлено исполнителю

- Структура модулей внутри `src/main`, `src/renderer`, `src/common`; формат IPC-сообщений.
- Схема разбиения кэша MSAL по ключам `Credentials`.
- Точный путь каталога данных плагина и способ получить путь к `helper.js` в установленном плагине.
- Параллелизм и таймауты ARM-запросов; вид UI в пределах п. 6.6.
- Как открыть браузер для входа: API Freelens для внешних ссылок или `shell.openExternal`.
