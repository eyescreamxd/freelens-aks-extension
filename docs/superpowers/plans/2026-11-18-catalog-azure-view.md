# Azure в каталоге: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** колонки Tenant/Subscription/Resource group и блок «Azure» с деревом тенант → подписка → кластер (компактно/подробно, сворачивание) в Catalog → Clusters.

**Architecture:** чистая функция группировки в `src/common`, новое поле вида в `AksStore` (пишет только main по запросу `aks:set-catalog-view`, в renderer приходит синхронизацией хоста), регистрация `additionalCategoryColumns` и `customCategoryViews` в renderer-расширении; компонент только читает renderer-копию `AksStore` и сущности каталога.

**Tech Stack:** TypeScript, React 19, mobx 7 (`observer`), vitest + Testing Library, `@freelensapp/extensions` 2.0.0.

**Spec:** `docs/superpowers/specs/2026-11-18-catalog-azure-view-design.md`

## Global Constraints

- Регистрации — для категории `kind: "KubernetesCluster"`, `group: "entity.k8slens.dev"`.
- Только сущности с `metadata.source === "azure-aks"` получают значения колонок; остальным — `""` (и в `sortCallback`, и в `searchFilter`).
- Единственный новый IPC-канал — `aks:set-catalog-view` (renderer просит main сохранить вид); данные — renderer `AksStore` (`clusters`, `clusterInfo`, `overrides`, `accountOrder`, `catalogView`), который renderer только читает, и сущности каталога.
- Поле вида в `AksStore`: `catalogView: { mode: "compact" | "detailed"; collapsed: boolean }`, по умолчанию `{ mode: "compact", collapsed: false }`; неверное значение в файле → значение по умолчанию; `toJSON` отдаёт простой объект (`toJS`), как остальные поля.
- Блок рендерится только в корневом окне (`isRootFrame()` из `src/renderer/frame.ts`).
- Стили: как в `src/renderer/ui.tsx` — inline `CSSProperties` с `var(--…)` темы хоста, без своей таблицы стилей, Tailwind и CSS Modules.
- Никаких секретов в UI; ошибки показываются текстом `clusterInfo[key].error` как есть (он уже без секретов).
- Файлы без лицензионного заголовка, как остальные файлы репозитория.

## Review Focus

1. Кластер без `tenantName`/`subscriptionName` (пустая строка) — группа подписывается ID, а не пустым заголовком.
2. Хранилище без кластеров и без учёток — подсказка вместо пустого дерева; блок не падает.
3. Сущность каталога для ключа ещё не создана (или уже удалена) — кластер показывается со статусом «unknown», «Connect» недоступен.
4. Два тенанта с одинаковым именем — не сливаются в одну группу (группировка по ID, подпись по имени).
5. Обновление хранилища при открытом каталоге — дерево перерисовывается (mobx `observer`).

---

### Task 1: группировка и поле вида

**Files:**
- Create: `src/common/catalog-tree.ts`, `src/common/catalog-tree.test.ts`
- Modify: `src/common/store.ts` (поле `catalogView`, `setCatalogView`, `fromStore`, `toJSON`), `src/common/store-shape.ts` (`toCatalogView`), `src/common/store.test.ts`

**Interfaces:**
- Produces:
  - `export interface TreeCluster { key: string; cluster: AksCluster; info?: ClusterInfo }`
  - `export interface TreeSubscription { subscriptionId: string; label: string; clusters: TreeCluster[] }`
  - `export interface TreeTenant { tenantId: string; label: string; subscriptions: TreeSubscription[] }`
  - `export function buildCatalogTree(clusters: Record<string, AksCluster>, info: Record<string, ClusterInfo>): TreeTenant[]`
  - `export type CatalogView = { mode: "compact" | "detailed"; collapsed: boolean }`, `export const DEFAULT_CATALOG_VIEW: CatalogView`
  - `AksStore#catalogView: CatalogView`, `AksStore#setCatalogView(next: CatalogView): void`
  - `export function toCatalogView(value: unknown): CatalogView` (store-shape)

- [ ] **Step 1: тесты `catalog-tree.test.ts`:** `groups by tenant id then subscription id, labels by name` (два тенанта с одинаковым `tenantName` → две группы); `falls back to the id when a name is empty`; `sorts tenants, subscriptions and clusters by label case-insensitively`; `attaches clusterInfo by key`; `returns [] for no clusters`.
- [ ] **Step 2:** `pnpm test:unit src/common/catalog-tree.test.ts` → FAIL (модуль не найден).
- [ ] **Step 3:** реализовать `buildCatalogTree` (группировка по `tenantId`/`subscriptionId`, сортировка `localeCompare(…, undefined, { sensitivity: "base" })`).
- [ ] **Step 4:** тесты в `store.test.ts`: `catalogView defaults to compact and expanded`; `loads a valid catalogView`; `replaces an invalid catalogView with the default` (`{ mode: "wide" }`, `null`, строка); `toJSON emits catalogView as a plain object` (`structuredClone` не бросает).
- [ ] **Step 5:** FAIL → реализовать `toCatalogView`, поле и сеттер (`@action`) → PASS.
- [ ] **Step 6:** `pnpm test:unit src/common` → PASS; commit `feat(common): catalog tree grouping and stored view mode`.

### Task 2: колонки каталога

**Files:**
- Create: `src/renderer/catalog-columns.ts`, `src/renderer/catalog-columns.test.ts`
- Modify: `src/renderer/index.tsx` (`this.additionalCategoryColumns = catalogColumns(store)`)

**Interfaces:**
- Consumes: renderer `AksStore` (`clusters`).
- Produces: `export function catalogColumns(store: Pick<AksStore, "clusters">): Renderer.AdditionalCategoryColumnRegistration[]` (тип — тот, что экспортирует API для `additionalCategoryColumns`; если он не реэкспортирован, вывести из поля `LensRendererExtension["additionalCategoryColumns"][number]`).

- [ ] **Step 1: тесты:** три колонки с id `aks-tenant`, `aks-subscription`, `aks-resource-group`, заголовки `Tenant`, `Subscription`, `Resource group`, `kind`/`group` из Global Constraints; для сущности `azure-aks` `renderCell`/`sortCallback`/`searchFilter` дают имя (или ID при пустом имени) / resource group; для чужой сущности и для ключа, которого нет в store, — `""`.
- [ ] **Step 2:** FAIL → реализовать (значение берётся из `store.clusters[entity.getId()]`, проверка `Object.hasOwn`) → PASS.
- [ ] **Step 3:** зарегистрировать в `index.tsx`; тест в `index.test.tsx`: расширение экспонирует три колонки.
- [ ] **Step 4:** commit `feat(renderer): tenant, subscription and resource group catalog columns`.

### Task 3: блок «Azure» над таблицей

**Files:**
- Create: `src/renderer/catalog-view.tsx`, `src/renderer/catalog-view.test.tsx`
- Modify: `src/renderer/index.tsx` (`this.customCategoryViews = [{ kind, group, priority: 10, components: { View } }]` только при `isRootFrame()`); стили — общие константы в `src/renderer/ui.tsx`.

**Interfaces:**
- Consumes: `buildCatalogTree`, `AksStore#catalogView` (чтение), `IPC.setCatalogView` (запись через main), сущности каталога `Renderer.Catalog.catalogEntities` (статус `entity.status.phase`), навигация `Renderer.Navigation.navigate(\`/cluster/${key}\`)`.
- Produces: `export const AzureCatalogView: React.ComponentType<{ store: …; entities: { getById(id: string): { status: { phase: string } } | undefined }; navigate: (path: string) => void; setView: (next: CatalogView) => void }>` — зависимости передаются пропсами, чтобы тесты не трогали хост; `index.tsx` подставляет реальные.

- [ ] **Step 1: тесты (Testing Library):**
  - `shows a sign-in hint when there are no clusters`;
  - `compact view lists tenant, subscription and cluster names with status and Connect`;
  - `detailed view adds version, region, power state, auth mode, resource group and the config error`;
  - `toggle switches the mode and stores it` (вызов `setCatalogView` с `{ mode: "detailed", collapsed: false }`);
  - `collapse hides the tree and is stored`;
  - `Connect navigates to /cluster/<key>`;
  - `cluster without a catalog entity shows unknown status and a disabled Connect` (Review Focus 3);
  - `re-renders when the store changes` (mobx observable store, Review Focus 5).
- [ ] **Step 2:** FAIL → реализовать `observer`-компонент; режим входа — `selectAuthMode(cluster, overrides[key])` из `src/common/model.ts`, подпись `authLabel`; статусы: `connected`/`connecting`/`disconnected`/`unknown` из `phase` → PASS.
- [ ] **Step 3:** регистрация в `index.tsx` + тест в `index.test.tsx` (есть в корневом окне, нет в окне кластера).
- [ ] **Step 4:** полный прогон с Node 24: `pnpm build`, `pnpm type:check`, `pnpm test:unit`, `pnpm biome:check`, `pnpm knip:check` — всё зелёное.
- [ ] **Step 5:** README: раздел про колонки и блок «Azure» (2–4 строки). Commit `feat(renderer): Azure tree view above the catalog clusters table`.
