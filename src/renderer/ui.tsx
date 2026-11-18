import type { CSSProperties } from "react";

/** Secondary text and warnings use host theme variables, so no stylesheet is needed. */
export const mutedStyle: CSSProperties = { color: "var(--textColorSecondary)", fontSize: "0.85em" };
export const warningStyle: CSSProperties = { color: "var(--colorWarning)" };
export const errorStyle: CSSProperties = { color: "var(--colorError)" };
export const rowStyle: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };
export const successStyle: CSSProperties = { color: "var(--colorSuccess)" };

/** The Azure block above the catalog's cluster table: a bordered panel with nested, unmarked lists. */
export const panelStyle: CSSProperties = {
  border: "1px solid var(--hrColor)",
  borderRadius: 4,
  padding: "8px 12px",
  marginBottom: 12,
};
export const treeListStyle: CSSProperties = { listStyle: "none", margin: 0, paddingLeft: 16 };
