// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { observable, runInAction } from "mobx";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { fakeClient } from "../../test/fake-client";
import { type AksStatus, IPC } from "../common/ipc";
import { AZURE_CLI_CLIENT_ID, type DiscoveryAccount } from "../common/model";
import { AccountsPreference, ClientIdPreference, ConcurrencyPreference, type SettingsStore } from "./preferences";

import type { AksClient } from "./client";

/** The three sections of the Azure AKS tab, as the host lays them out one below the other. */
function PreferencesView({ client, store }: { client: AksClient; store: SettingsStore }) {
  return (
    <>
      <AccountsPreference client={client} />
      <ClientIdPreference client={client} store={store} />
      <ConcurrencyPreference client={client} store={store} />
    </>
  );
}

const account = (id: string, overrides: Partial<DiscoveryAccount> = {}): DiscoveryAccount => ({
  accountId: id,
  username: `${id}@example.com`,
  state: "ok",
  tenants: [{ tenantId: `t-${id}`, displayName: `Tenant ${id}`, state: "ok" }],
  ...overrides,
});

const status = (overrides: Partial<AksStatus> = {}): AksStatus => ({
  storage: "available",
  storageSource: "host",
  helper: "ok",
  endpoint: "ok",
  accounts: [],
  refreshing: false,
  signingIn: false,
  ...overrides,
});

const GOOD = "11111111-2222-3333-4444-555555555555";

/** The Save button nearest to `input`: each setting has its own. */
function saveNextTo(input: HTMLElement): HTMLButtonElement {
  for (let el = input.parentElement; el !== null; el = el.parentElement) {
    const save = within(el).queryByRole("button", { name: "Save" });
    if (save !== null) return save as HTMLButtonElement;
  }
  throw new Error("No Save button near the input");
}

const store = () => ({ clientId: "client-1", concurrency: 4 });

function renderWith(s: AksStatus) {
  const fake = fakeClient({ [IPC.status]: { ok: true, value: s } });
  const view = render(<PreferencesView client={fake.client} store={store()} />);
  return { ...fake, ...view };
}

describe("PreferencesView", () => {
  it("offers no sign-in and points to --password-store when storage is unavailable", async () => {
    renderWith(status({ storage: "unavailable", helper: "failed", endpoint: "stopped" }));
    expect(await screen.findByText(/--password-store/)).toBeTruthy();
    expect(screen.getByText(/Secure storage is unavailable/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });

  it("lists accounts with their own Sign out, plus Add account and Refresh", async () => {
    const { client } = renderWith(status({ accounts: [account("a"), account("b")] }));
    expect(await screen.findByText("a@example.com")).toBeTruthy();
    expect(screen.getByText("b@example.com")).toBeTruthy();
    const signOut = screen.getAllByRole("button", { name: "Sign out" });
    expect(signOut).toHaveLength(2);
    fireEvent.click(signOut[1]);
    expect(client.invoke).toHaveBeenCalledWith(IPC.signOut, "b");
    expect(screen.getByRole("button", { name: "Add account" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(client.invoke).toHaveBeenCalledWith(IPC.refresh);
    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    expect(client.invoke).toHaveBeenCalledWith(IPC.addAccount);
  });

  it("marks an account that just signed in while its tenants and clusters are listed", async () => {
    renderWith(status({ refreshing: true, accounts: [account("a"), account("b", { tenants: [], listing: true })] }));
    expect(await screen.findByText("b@example.com")).toBeTruthy();
    expect(screen.getAllByText("Listing tenants and clusters…")).toHaveLength(1);
  });

  it("shows a tenant that needs sign-in under its account with a button for it", async () => {
    const { client } = renderWith(
      status({
        accounts: [
          account("a", {
            tenants: [
              { tenantId: "t1", displayName: "Contoso", state: "needs-sign-in" },
              { tenantId: "t2", displayName: "Fabrikam", state: "ok", error: "partial listing" },
            ],
          }),
        ],
      }),
    );
    expect(await screen.findByText("Contoso")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to tenant" }));
    expect(client.invoke).toHaveBeenCalledWith(IPC.signInTenant, "a", "t1");
    // An error stays visible although the tenant itself is ok.
    expect(screen.getByText("partial listing")).toBeTruthy();
  });

  it("shows no helper warning while activation is still checking the helper", async () => {
    renderWith(status({ helper: "checking", accounts: [account("a")] }));
    expect(await screen.findByText("a@example.com")).toBeTruthy();
    expect(screen.queryByText(/Credential helper could not start/)).toBeNull();
  });

  it("explains a failed helper, the sign-in in progress, notice and error", async () => {
    renderWith(status({ helper: "failed", signingIn: true, notice: "Endpoint reassigned", error: "Refresh failed" }));
    expect(await screen.findByText(/Credential helper could not start \(ELECTRON_RUN_AS_NODE\)/)).toBeTruthy();
    expect(screen.getByText("Waiting for the sign-in in your browser")).toBeTruthy();
    expect(screen.getByText("Endpoint reassigned")).toBeTruthy();
    expect(screen.getByText("Refresh failed")).toBeTruthy();
  });

  it("shows a sign-in in progress as a banner that says what to do, with a button to cancel it", async () => {
    const { client } = renderWith(status({ signingIn: true }));
    const banner = await screen.findByRole("status");
    expect(within(banner).getByText("Waiting for the sign-in in your browser")).toBeTruthy();
    expect(within(banner).getByText(/Copy its address to the right browser/)).toBeTruthy();
    fireEvent.click(within(banner).getByRole("button", { name: "Cancel sign-in" }));
    expect(client.invoke).toHaveBeenCalledWith(IPC.cancelSignIn);
  });

  it("shows where secrets are stored", async () => {
    renderWith(status({ storageSource: "safeStorage" }));
    expect(await screen.findByText("Secrets are kept in the OS keychain (Electron safeStorage)")).toBeTruthy();
  });

  it("shows the error of a failed request", async () => {
    const fake = fakeClient({
      [IPC.status]: { ok: true, value: status({ accounts: [account("a")] }) },
      [IPC.signOut]: { ok: false, error: "Sign-out failed" },
    });
    render(<PreferencesView client={fake.client} store={store()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Sign-out failed")).toBeTruthy();
  });

  it("follows status broadcasts and disposes its listener on unmount", async () => {
    const fake = renderWith(status());
    await screen.findByText("No accounts yet.");
    fake.emit(IPC.statusChanged, status({ accounts: [account("z")] }));
    expect(await screen.findByText("z@example.com")).toBeTruthy();
    expect(fake.listenerCount(IPC.statusChanged)).toBe(1);
    fake.unmount();
    expect(fake.dispose).toHaveBeenCalled();
    expect(fake.listenerCount(IPC.statusChanged)).toBe(0);
  });

  it("asks main to save the client ID, falling back to the default when emptied; it never writes the store", async () => {
    const s = observable({ clientId: "client-1", concurrency: 4 });
    const fake = fakeClient({ [IPC.status]: { ok: true, value: status() } });
    render(<PreferencesView client={fake.client} store={s} />);
    const input = (await screen.findByLabelText("Client ID")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: `  ${GOOD}  ` } });
    fireEvent.click(saveNextTo(input));
    await waitFor(() => expect(fake.client.invoke).toHaveBeenCalledWith(IPC.setClientId, GOOD));
    // Shown as saved until the synced store catches up, and then as the store's value.
    await waitFor(() => expect(input.value).toBe(GOOD));
    expect(s.clientId).toBe("client-1");
    act(() => {
      runInAction(() => {
        s.clientId = GOOD;
      });
    });
    expect(saveNextTo(input).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(saveNextTo(input));
    await waitFor(() => expect(fake.client.invoke).toHaveBeenLastCalledWith(IPC.setClientId, AZURE_CLI_CLIENT_ID));
  });

  it("keeps the edited client ID and shows the error when main refuses it", async () => {
    const fake = fakeClient({
      [IPC.status]: { ok: true, value: status() },
      [IPC.setClientId]: { ok: false, error: "Invalid client ID" },
    });
    render(<PreferencesView client={fake.client} store={store()} />);
    const input = (await screen.findByLabelText("Client ID")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: `  ${GOOD}  ` } });
    fireEvent.click(saveNextTo(input));
    expect(await screen.findByText("Invalid client ID")).toBeTruthy();
    expect(input.value).toBe(`  ${GOOD}  `);
  });

  it("rejects a client ID that is not a GUID: error shown, Save disabled, nothing sent", async () => {
    const fake = fakeClient({ [IPC.status]: { ok: true, value: status() } });
    render(<PreferencesView client={fake.client} store={store()} />);
    const input = await screen.findByLabelText("Client ID");
    fireEvent.change(input, { target: { value: "not-a-guid" } });
    expect(screen.getByText(/Client ID must be a GUID/)).toBeTruthy();
    const save = saveNextTo(input);
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(fake.client.invoke).not.toHaveBeenCalledWith(IPC.setClientId, expect.anything());
  });

  it("shows a client ID that the synced store delivers after the first render", async () => {
    const s = observable({ clientId: "", concurrency: 4 });
    const fake = fakeClient({ [IPC.status]: { ok: true, value: status() } });
    render(<PreferencesView client={fake.client} store={s} />);
    const input = (await screen.findByLabelText("Client ID")) as HTMLInputElement;
    expect(input.value).toBe("");
    act(() => {
      runInAction(() => {
        s.clientId = GOOD;
      });
    });
    await waitFor(() => expect(input.value).toBe(GOOD));
  });

  it("asks main to save the number of parallel credential calls, and refuses one outside 1 to 16", async () => {
    const s = observable({ clientId: "client-1", concurrency: 4 });
    const fake = fakeClient({ [IPC.status]: { ok: true, value: status() } });
    render(<PreferencesView client={fake.client} store={s} />);
    const input = (await screen.findByLabelText("Parallel credential calls")) as HTMLInputElement;
    expect(input.value).toBe("4");
    const save = saveNextTo(input);
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "17" } });
    expect(screen.getByText(/whole number from 1 to 16/)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.click(save);
    await waitFor(() => expect(fake.client.invoke).toHaveBeenCalledWith(IPC.setConcurrency, 8));
    expect(s.concurrency).toBe(4);
  });
});
