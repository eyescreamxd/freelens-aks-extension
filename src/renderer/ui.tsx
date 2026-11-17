import type { CSSProperties } from "react";

/** Secondary text and warnings use host theme variables, so no stylesheet is needed. */
export const mutedStyle: CSSProperties = { color: "var(--textColorSecondary)", fontSize: "0.85em" };
export const warningStyle: CSSProperties = { color: "var(--colorWarning)" };
export const errorStyle: CSSProperties = { color: "var(--colorError)" };
export const rowStyle: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };
