// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { fakeClient } from "../../test/fake-client";
import { type EventEntry, IPC } from "../common/ipc";
import { AccessBanner, accessAdvice, EventsPanel } from "./diagnostics";

const EVENTS: EventEntry[] = [
  {
    time: "2026-12-17T12:06:25.000Z",
    level: "warn",
    message:
      "[AKS-CONNECTOR]: config of cluster sandbox: no access to cluster config: listClusterAdminCredential denied (403)",
  },
  { time: "2026-12-17T12:05:00.000Z", level: "info", message: "[AKS-CONNECTOR]: the extension was uninstalled" },
];

describe("accessAdvice", () => {
  it("names the Azure role for each credential call that was refused", () => {
    expect(accessAdvice("no access to cluster config: listClusterAdminCredential denied (403)").roles).toEqual([
      "Azure Kubernetes Service Cluster Admin Role",
    ]);
    expect(
      accessAdvice(
        "no access to cluster config: listClusterUserCredential denied (403), listClusterAdminCredential denied (403)",
      ).roles,
    ).toEqual(["Azure Kubernetes Service Cluster User Role", "Azure Kubernetes Service Cluster Admin Role"]);
    expect(accessAdvice(undefined).roles).toEqual([]);
  });
});

describe("EventsPanel", () => {
  it("lists the events newest first without the log prefix, and copies them all", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const fake = fakeClient({ [IPC.events]: { ok: true, value: EVENTS } });
    render(<EventsPanel client={fake.client} />);
    const list = await screen.findByRole("list", { name: "Recent events" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("config of cluster sandbox");
    expect(items[0].textContent).not.toContain("[AKS-CONNECTOR]");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("listClusterAdminCredential")));
  });

  it("shows only the events of one cluster when given its name", async () => {
    const fake = fakeClient({ [IPC.events]: { ok: true, value: EVENTS } });
    render(<EventsPanel client={fake.client} filter="sandbox" />);
    const list = await screen.findByRole("list", { name: "Recent events" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("says when there is nothing to show, and opens the log folder", async () => {
    const fake = fakeClient({ [IPC.events]: { ok: true, value: [] } });
    render(<EventsPanel client={fake.client} />);
    expect(await screen.findByText("No events yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open log folder" }));
    await waitFor(() => expect(fake.client.invoke).toHaveBeenCalledWith(IPC.openLogFolder));
  });
});

describe("AccessBanner", () => {
  it("says what was refused, which role to ask for, and what to do next", () => {
    render(<AccessBanner error="no access to cluster config: listClusterAdminCredential denied (403)" />);
    const banner = screen.getByRole("alert");
    expect(within(banner).getByText("No access to this cluster's configuration")).toBeTruthy();
    expect(banner.textContent).toContain("Azure Kubernetes Service Cluster Admin Role");
    expect(banner.textContent).toContain("listClusterAdminCredential denied (403)");
    expect(banner.textContent).toContain("sign out of the account and sign in again");
  });
});
