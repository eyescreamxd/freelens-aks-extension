import { Renderer } from "@freelensapp/extensions";
import { useCallback, useEffect, useState } from "react";
import { type EventEntry, IPC } from "../common/ipc";
import { useCall } from "./hooks";
import { bannerStyle, cardStyle, chipStyle, errorStyle, mutedStyle, rowStyle, titleStyle } from "./ui";

import type { AksClient } from "./client";

const { Button, Icon } = Renderer.Component;

/** The Azure role that grants each credential call the extension makes. */
const ROLE_OF_CALL: ReadonlyArray<[call: string, role: string]> = [
  ["listClusterUserCredential", "Azure Kubernetes Service Cluster User Role"],
  ["listClusterAdminCredential", "Azure Kubernetes Service Cluster Admin Role"],
];

/** The roles to ask for, from the recorded error that names the refused calls. */
export function accessAdvice(error: string | undefined): { roles: string[] } {
  if (error === undefined) return { roles: [] };
  return { roles: ROLE_OF_CALL.filter(([call]) => error.includes(`${call} denied`)).map(([, role]) => role) };
}

const LEVEL_COLOR: Record<EventEntry["level"], string> = {
  info: "var(--colorInfo)",
  warn: "var(--colorWarning)",
};

const PREFIX = /^\[AKS-CONNECTOR\]:\s*/;

const timeOf = (iso: string): string => {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleTimeString();
};

/**
 * Why a cluster cannot connect: the calls Azure refused, the role to ask for, and the steps that pick up a role
 * granted since. Shown in the cluster's Azure tab in place of the plain warning.
 */
export function AccessBanner({ error }: { error: string | undefined }) {
  const { roles } = accessAdvice(error);
  return (
    <div role="alert" style={{ ...bannerStyle("var(--colorError)"), alignItems: "flex-start" }}>
      <Icon material="lock" style={{ color: "var(--colorError)" }} />
      <div style={{ minWidth: 0 }}>
        <div style={titleStyle}>No access to this cluster's configuration</div>
        <div style={mutedStyle}>Azure said: {error ?? "the configuration was not fetched yet"}.</div>
        {roles.length > 0 && (
          <div style={{ marginTop: 6 }}>
            Ask an owner of the cluster for{" "}
            {roles.map((role, index) => (
              <span key={role}>
                {index > 0 && " or "}
                <strong>{role}</strong>
              </span>
            ))}
            .
          </div>
        )}
        <div style={{ ...mutedStyle, marginTop: 6 }}>
          A new role can take a few minutes to reach Azure. Then press Refresh cluster config; if it still fails, sign
          out of the account and sign in again, which also gets a fresh token.
        </div>
      </div>
    </div>
  );
}

/**
 * The recent events of the extension, newest first: what it did and what failed. Reloads on every status broadcast.
 * With `filter`, only the events whose text names it (a cluster's name) are shown.
 */
export function EventsPanel({ client, filter }: { client: AksClient; filter?: string }) {
  const [events, setEvents] = useState<EventEntry[] | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const { call, error } = useCall(client);

  const load = useCallback(async () => {
    const result = await client.invoke<EventEntry[]>(IPC.events);
    if (result.ok) setEvents(result.value);
  }, [client]);

  useEffect(() => {
    void load();
    return client.listen(IPC.statusChanged, () => void load());
  }, [client, load]);

  const shown = (events ?? []).filter((event) => filter === undefined || event.message.includes(filter));
  const copy = async () => {
    const text = shown.map((event) => `${event.time} ${event.level} ${event.message}`).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
  };

  return (
    <div style={cardStyle}>
      <div style={{ ...rowStyle, marginBottom: 8 }}>
        <Icon material="receipt_long" style={{ color: "var(--textColorSecondary)" }} />
        <span style={titleStyle}>{filter === undefined ? "Recent events" : `Recent events of ${filter}`}</span>
        <span style={{ flex: 1 }} />
        <Button label="Refresh" outlined onClick={() => void load()} />
        <Button label={copied ? "Copied" : "Copy"} disabled={shown.length === 0} onClick={() => void copy()} />
        <Button label="Open log folder" onClick={() => void call(IPC.openLogFolder)} />
      </div>
      {error !== undefined && <div style={errorStyle}>{error}</div>}
      {events !== undefined && shown.length === 0 ? (
        <div style={mutedStyle}>No events yet.</div>
      ) : (
        <ul
          aria-label="Recent events"
          style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 320, overflow: "auto" }}
        >
          {shown.map((event, index) => (
            <li
              // Events have no id; their order does not change between renders of one list.
              key={`${event.time}-${index}`}
              style={{
                ...rowStyle,
                flexWrap: "nowrap",
                alignItems: "baseline",
                padding: "4px 0",
                borderTop: index === 0 ? undefined : "1px solid var(--borderFaintColor)",
              }}
            >
              <span style={{ ...mutedStyle, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                {timeOf(event.time)}
              </span>
              <span style={chipStyle(LEVEL_COLOR[event.level])}>{event.level}</span>
              <span
                style={{ fontFamily: "var(--font-monospace, monospace)", fontSize: "0.85em", wordBreak: "break-word" }}
              >
                {event.message.replace(PREFIX, "")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
