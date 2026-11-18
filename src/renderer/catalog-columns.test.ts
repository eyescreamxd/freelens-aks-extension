import { describe, expect, it } from "vitest";
import { catalogColumns } from "./catalog-columns";

import type { Renderer } from "@freelensapp/extensions";

import type { AksCluster } from "../common/model";

type Entity = Parameters<Renderer.Component.AdditionalCategoryColumnRegistration["renderCell"]>[0];

const KEY = "a".repeat(64);

const cluster = (extra: Partial<AksCluster> = {}): AksCluster => ({
  key: KEY,
  resourceId: "/subscriptions/sub-1/resourceGroups/rg-main/providers/Microsoft.ContainerService/managedClusters/c",
  name: "c",
  tenantId: "11111111-1111-1111-1111-111111111111",
  tenantName: "Contoso",
  subscriptionId: "sub-1",
  subscriptionName: "Prod",
  resourceGroup: "rg-main",
  location: "westeurope",
  kubernetesVersion: "1.30.0",
  powerState: "Running",
  aadManaged: true,
  aadLegacy: false,
  azureRbac: false,
  localAccountsDisabled: false,
  privateCluster: false,
  accountIds: ["a"],
  ...extra,
});

const entity = (id: string, source: string | undefined): Entity =>
  ({ getId: () => id, metadata: { uid: id, name: id, source, labels: {} } }) as unknown as Entity;

const byId = (columns: ReturnType<typeof catalogColumns>, id: string) => {
  const column = columns.find((c) => c.id === id);
  if (column === undefined) throw new Error(`no column ${id}`);
  return column;
};

/** What the three callbacks of a column give for one entity. */
const values = (columns: ReturnType<typeof catalogColumns>, id: string, e: Entity) => {
  const column = byId(columns, id);
  return [column.renderCell(e), column.sortCallback?.(e), column.searchFilter?.(e)];
};

describe("catalogColumns", () => {
  it("declares tenant, subscription and resource group columns for the cluster category", () => {
    const columns = catalogColumns({ clusters: {} });
    expect(columns.map((c) => [c.id, c.titleProps.title, c.kind, c.group])).toEqual([
      ["aks-tenant", "Tenant", "KubernetesCluster", "entity.k8slens.dev"],
      ["aks-subscription", "Subscription", "KubernetesCluster", "entity.k8slens.dev"],
      ["aks-resource-group", "Resource group", "KubernetesCluster", "entity.k8slens.dev"],
    ]);
    for (const column of columns) {
      expect(column.sortCallback).toBeTypeOf("function");
      expect(column.searchFilter).toBeTypeOf("function");
    }
  });

  it("shows the names and the resource group of an azure-aks entity", () => {
    const columns = catalogColumns({ clusters: { [KEY]: cluster() } });
    const e = entity(KEY, "azure-aks");
    expect(values(columns, "aks-tenant", e)).toEqual(["Contoso", "Contoso", "Contoso"]);
    expect(values(columns, "aks-subscription", e)).toEqual(["Prod", "Prod", "Prod"]);
    expect(values(columns, "aks-resource-group", e)).toEqual(["rg-main", "rg-main", "rg-main"]);
  });

  it("shows the ID when a name is empty", () => {
    const columns = catalogColumns({ clusters: { [KEY]: cluster({ tenantName: "", subscriptionName: "" }) } });
    const e = entity(KEY, "azure-aks");
    expect(values(columns, "aks-tenant", e)).toEqual(Array(3).fill("11111111-1111-1111-1111-111111111111"));
    expect(values(columns, "aks-subscription", e)).toEqual(["sub-1", "sub-1", "sub-1"]);
  });

  it.each([
    ["an entity of another source", entity(KEY, "local")],
    ["an entity without a source", entity(KEY, undefined)],
    ["an azure-aks entity the store does not have", entity("b".repeat(64), "azure-aks")],
    ["an azure-aks entity whose ID is an Object.prototype key", entity("constructor", "azure-aks")],
  ])("gives empty strings for %s", (_name, e) => {
    const columns = catalogColumns({ clusters: { [KEY]: cluster() } });
    for (const column of columns) expect(values(columns, column.id, e)).toEqual(["", "", ""]);
  });

  it("reads the store on every call, so a refresh shows at once", () => {
    const store: { clusters: Record<string, AksCluster> } = { clusters: {} };
    const columns = catalogColumns(store);
    const e = entity(KEY, "azure-aks");
    expect(byId(columns, "aks-tenant").renderCell(e)).toBe("");
    store.clusters = { [KEY]: cluster() };
    expect(byId(columns, "aks-tenant").renderCell(e)).toBe("Contoso");
  });
});
