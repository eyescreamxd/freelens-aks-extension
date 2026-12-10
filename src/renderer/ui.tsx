import type { CSSProperties } from "react";

/** Secondary text and warnings use host theme variables, so no stylesheet is needed. */
export const mutedStyle: CSSProperties = { color: "var(--textColorSecondary)", fontSize: "0.85em" };
export const warningStyle: CSSProperties = { color: "var(--colorWarning)" };
export const errorStyle: CSSProperties = { color: "var(--colorError)" };
export const rowStyle: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };

/** A vertical stack with even spacing, for the parts of one preference. */
export const stackStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 12 };

/** One account: a bordered box on the tab background, its tenants inside. */
export const cardStyle: CSSProperties = {
  border: "1px solid var(--borderFaintColor)",
  borderRadius: 6,
  background: "var(--layoutTabsBackground)",
  padding: "12px 16px",
};

/** The text that names an item, in the theme's brightest color. */
export const titleStyle: CSSProperties = {
  color: "var(--textColorAccent)",
  fontWeight: 500,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

/** A short state word in a rounded outline of `color`, a theme variable. */
export function chipStyle(color: string): CSSProperties {
  return {
    color,
    border: `1px solid ${color}`,
    borderRadius: 10,
    padding: "1px 8px",
    fontSize: "0.8em",
    whiteSpace: "nowrap",
  };
}

/** A notice that needs the user: an accent bar on the left in `color`, a theme variable, on the card background. */
export function bannerStyle(color: string): CSSProperties {
  return {
    ...rowStyle,
    flexWrap: "nowrap",
    gap: 12,
    border: "1px solid var(--borderFaintColor)",
    borderLeft: `4px solid ${color}`,
    borderRadius: 6,
    background: "var(--layoutTabsBackground)",
    padding: "12px 16px",
  };
}
