import { Renderer } from "@freelensapp/extensions";

export interface MenuDeps {
  navigate: (path: string) => void;
  resetAdmin: (key: string) => Promise<void>;
}

interface MenuEntity {
  getId(): string;
  metadata: { source?: string; labels: Partial<Record<string, string>> };
}

/** Items for one of this extension's clusters; nothing for any other entity. */
export function aksMenuItems(
  entity: MenuEntity,
  deps: MenuDeps,
): Array<{ title: string; icon: string; onClick: () => void }> {
  if (entity.metadata.source !== "azure-aks") return [];
  const id = entity.getId();
  const items = [{ title: "Settings", icon: "settings", onClick: () => deps.navigate(`/entity/${id}/settings`) }];
  // The label is "admin" only when admin is both available and the selected mode.
  if (entity.metadata.labels["aks-auth"] === "admin") {
    items.push({ title: "Reset admin credentials", icon: "lock_reset", onClick: () => void deps.resetAdmin(id) });
  }
  return items;
}

/** Adds the items to the cluster context menu; returns a disposer that removes the handler. */
export function registerContextMenu(deps: MenuDeps): () => void {
  const category = Renderer.Catalog.catalogCategories.getForGroupKind("entity.k8slens.dev", "KubernetesCluster");
  if (category === undefined) return () => {};
  const handler = (
    entity: MenuEntity,
    context: { menuItems: Array<{ title: string; icon?: string; onClick: () => void }> },
  ) => {
    context.menuItems.push(...aksMenuItems(entity, deps));
  };
  category.on("contextMenuOpen", handler);
  return () => category.off("contextMenuOpen", handler);
}
