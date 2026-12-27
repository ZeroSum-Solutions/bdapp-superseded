// Etsy, Klaviyo, Shippo and Faire cards, and where a return is shown (connections.md C-36..C-42).
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { connectionRetentionLine, OAUTH_TOOLKITS, READ_SCOPE_DISCLOSURES, type OauthToolkit } from "@zs/contracts";
import { ConnectionsView } from "../src/components/account/connections-view";
import { OauthCard } from "../src/components/account/oauth-card";
import { ReconnectNotice } from "../src/components/home/reconnect-notice";
import type { ManagedConnection, PendingManagedConnection } from "../src/lib/api";
import { ApiError } from "../src/lib/api/errors";
import { connectionChecklist } from "../src/lib/connection-rows";
import {
  forgetPending, pendingRemembered, reauthorizeHomeLine, reconnectStore, rememberPending, rememberStarted, startedToolkit,
} from "../src/lib/managed-connections";
import { oauthWords, returnWords, shownToolkits } from "../src/lib/oauth-connections";
import { failQuery, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/account/connections" }));

const DOMAINS: Record<OauthToolkit, string> = { etsy: "haldenrowe.etsy.com", klaviyo: "klaviyo.com", shippo: "goshippo.com", faire: "faire.com" };
const conn = (toolkit: string, patch: Partial<ManagedConnection> = {}): ManagedConnection => ({
  id: "b7d9f1a3-5c7e-4a9b-8d1f-000000000001", toolkit, accountLabel: "Halden & Rowe",
  accountDomain: DOMAINS[toolkit as OauthToolkit] ?? "halden-rowe.myshopify.com", tier: "oauth", status: "active", reauthorizeReason: null,
  revokeFailed: false, readBlocked: false, lastCheckedAt: "2026-11-06T12:00:00.000Z", createdAt: "2026-11-05T12:00:00.000Z", ...patch });
const waitingFor = (toolkit: OauthToolkit): PendingManagedConnection => ({ grantId: "g".repeat(43), toolkit, shopDomain: DOMAINS[toolkit],
  accountLabel: "Halden & Rowe", expiresAt: "2026-11-06T12:10:00.000Z", tokensWithAccess: 1 });
const text = (html: string) => html.replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const flat = (line: string) => line.replace(/\s+/g, " ");
type Props = Parameters<typeof OauthCard>[0];
const card = (toolkit: OauthToolkit, props: Partial<Props> = {}) =>
  renderScreen(h(OauthCard, { toolkit, offered: true, connections: [], pending: null, notice: null, onNotice: () => undefined, waiting: false, arrived: false, ...props }), {});
const view = (items: ManagedConnection[] | Error, offered: OauthToolkit[] | Error, o: { pending?: PendingManagedConnection | Error; staff?: boolean } = {}) =>
  renderScreen(h(ConnectionsView), { staff: o.staff ?? false, fill: (c: QueryClient) => {
    c.setQueryData(keys.setup, { templates: [], applied: null });
    if (items instanceof Error) failQuery(c, keys.managedConnections, items); else c.setQueryData(keys.managedConnections, items);
    if (o.pending instanceof Error) failQuery(c, keys.managedPending, o.pending); else c.setQueryData(keys.managedPending, o.pending ?? null);
    if (offered instanceof Error) failQuery(c, keys.managedOffered, offered); else c.setQueryData(keys.managedOffered, offered);
  } });
const cards = (html: string) => [...html.matchAll(/data-testid="(\w+)-card"/g)].map((m) => m[1]);

describe("oauth connection cards", () => {
  it("shows each provider's retention line before the owner leaves, and again with the account to confirm (C-37, C-41)", () => {
    for (const toolkit of OAUTH_TOOLKITS) {
      const words = oauthWords(toolkit), before = card(toolkit);
      expect(text(before)).toContain(flat(connectionRetentionLine(toolkit)));
      expect(before).toMatch(new RegExp(`<button[^>]*aria-describedby="${toolkit}-before"`));
      expect(text(before)).toContain(`Connect ${words.name}`);
      const confirm = card(toolkit, { pending: waitingFor(toolkit) });
      for (const s of ["Connect Halden & Rowe?", DOMAINS[toolkit], words.reads, flat(connectionRetentionLine(toolkit)),
        flat(READ_SCOPE_DISCLOSURES["connections:read"]), "1 token can read", "Cancel"]) expect(text(confirm)).toContain(s);
      expect(confirm).not.toContain(`data-testid="${toolkit}-connect"`);
    }
    expect(card("etsy", { pending: waitingFor("faire") })).not.toContain("etsy-confirm");
  });

  it("keeps one live connection, offers reconnect only while offered, and tells the owner how to end access (C-39, C-40, C-42)", () => {
    for (const status of ["active", "reauthorize", "disconnecting"] as const) {
      expect(card("klaviyo", { connections: [conn("klaviyo", { status })] })).not.toContain('data-testid="klaviyo-connect"');
    }
    const stale = [conn("klaviyo", { status: "reauthorize", reauthorizeReason: "auth_error" })];
    expect(text(card("klaviyo", { connections: stale }))).toMatch(/until you reconnect it.*Reconnect Halden & Rowe.*Disconnect Halden & Rowe/);
    const gone = text(card("klaviyo", { connections: stale, offered: false }));
    expect([gone.includes("Reconnect Halden & Rowe"), gone.includes("Disconnect Halden & Rowe"), gone.includes("Connect Klaviyo")])
      .toEqual([false, true, false]);
    expect(gone).toContain("Reconnecting is not available here right now.");
    expect(gone).not.toContain("until you reconnect it");
    // C-34: only Etsy's orders are quoted in drafts, and both dialogs say that those go.
    const erases = (["etsy", "klaviyo", "shippo", "faire"] as const).filter((k) =>
      [oauthWords(k).disconnect, oauthWords(k).reconnect].every((l) => l.some((line) => line.includes("are erased here"))));
    expect(erases).toEqual(["etsy"]);
    const ended = text(card("shippo", { connections: [conn("shippo", { status: "disconnected", accountLabel: null, revokeFailed: true })] }));
    expect(ended).toContain("Shippo account");
    expect(ended).toContain("We deleted our key. To end the app's access, remove it in your Shippo settings.");
    expect(ended).toContain("Connect Shippo");
    expect(oauthWords("etsy").revokeFailed).toContain("Etsy did not confirm");
    expect(card("etsy", { connections: [conn("shopify")] })).not.toContain("etsy-row");
  });

  it("lists the offered toolkits, plus any still connected or waiting, for owners only (C-42)", () => {
    expect(shownToolkits(["faire"], [conn("etsy"), conn("shopify")], "klaviyo")).toEqual(["etsy", "klaviyo", "faire"]);
    expect(shownToolkits([], [conn("etsy", { status: "disconnected" })], "shopify")).toEqual([]);
    const all = view([], ["etsy", "faire"]);
    expect(cards(all).filter((c) => (OAUTH_TOOLKITS as readonly string[]).includes(c!))).toEqual(["etsy", "faire"]);
    expect(text(all)).toContain("Connect Google Calendar, Shopify, Etsy and Faire here.");
    const none = view([], new ApiError("not_found", "x", 404));
    expect(text(none)).toContain("Connect Google Calendar and Shopify here.");
    expect(text(none)).not.toContain("We couldn't check which other services");
    const failed = view([conn("etsy")], new ApiError("server", "x", 500));
    expect([cards(failed).includes("etsy"), text(failed).includes("We couldn't check which other services")]).toEqual([true, true]);
    expect(cards(view([conn("etsy")], ["etsy"], { staff: true }))).not.toContain("etsy");
    const pending = view([], ["etsy"], { pending: waitingFor("etsy") });
    expect([pending.includes("etsy-confirm-label"), pending.includes("shopify-confirm-label")]).toEqual([true, false]);
  });

  it("keeps the waiting account in reach when the list or the wait cannot be read", () => {
    const down = new ApiError("server", "x", 500), blind = view(down, ["etsy", "faire"], { pending: waitingFor("etsy") });
    expect([cards(blind).filter((id) => OAUTH_TOOLKITS.some((t) => t === id)), blind.includes("etsy-confirm-label")]).toEqual([["etsy"], true]);
    const unsure = "We couldn't check whether an account is waiting for you to confirm.";
    expect(text(view([], ["etsy"], { pending: down }))).toContain(unsure);
    expect(text(view([], ["etsy"], { pending: new ApiError("not_found", "x", 404) }))).not.toContain(unsure);
    expect(text(view([], ["etsy"], { pending: down, staff: true }))).not.toContain(unsure);
  });

  it("keeps an unconfirmed disconnect on Home until it is replaced, except Shippo's", () => {
    const left = (toolkit: string) => conn(toolkit, { status: "disconnected", revokeFailed: true });
    const row = (items: ManagedConnection[], id: string) => connectionChecklist([], items).find((i) => i.id === id);
    for (const id of ["etsy", "klaviyo", "faire"] as const) {
      expect(row([left(id)], id)).toMatchObject({ status: "action", detail: oauthWords(id).revokeFailed, actionLabel: "See steps" });
    }
    expect([row([left("shippo")], "shippo"), row([conn("etsy", { status: "disconnected" })], "etsy")]).toEqual([undefined, undefined]);
    const newer = conn("etsy", { id: "b7d9f1a3-5c7e-4a9b-8d1f-000000000002", createdAt: "2026-11-06T12:00:00.000Z" });
    expect(row([left("etsy"), newer], "etsy")).toMatchObject({ status: "ok" });
  });

  it("remembers which service was opened, and stays neutral when it does not know", () => {
    const kept = new Map<string, string>();
    const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k) };
    expect(startedToolkit(store, 0)).toBeNull();
    rememberPending(store, 0); rememberStarted(store, "faire", 0);
    expect([startedToolkit(store, 599_999), startedToolkit(store, 600_000), pendingRemembered(store, 1)]).toEqual(["faire", null, false]);
    forgetPending(store); expect(startedToolkit(store, 1)).toBeNull();
    for (const odd of ["gmail", "<b>", ""]) { rememberStarted(store, odd, 0); expect(startedToolkit(store, 1)).toBeNull(); }
    expect(startedToolkit(undefined, 0)).toBeNull();
    expect(returnWords("faire").notice("connected", null)).toMatchObject({ tone: "success", message: expect.stringContaining("wholesale orders") });
    for (const reason of Object.keys(returnWords(null).reasons)) {
      expect(returnWords(null).notice("error", reason)!.message).not.toMatch(/Shopify|Etsy|Klaviyo|Shippo|Faire/);
    }
  });

  it("reconnects without a store address, and says on Home which service stopped", async () => {
    const start = vi.fn(async () => ({ authorizeUrl: "https://www.etsy.com/oauth/connect" }));
    const off = conn("etsy", { status: "disconnected" });
    const api = { disconnectManagedConnection: async () => off, listManagedConnections: async () => [off], startManagedConnect: start };
    await reconnectStore(api as never, conn("etsy", { status: "reauthorize" }), "key", { sleep: async () => undefined } as never);
    expect(start.mock.calls).toEqual([["etsy"]]);
    const stopped = [conn("etsy", { status: "reauthorize" }), conn("klaviyo", { status: "reauthorize" })];
    expect(reauthorizeHomeLine(stopped)).toBe("Etsy and Klaviyo need you to reconnect. Agents cannot read them until you do.");
    expect(reauthorizeHomeLine([conn("etsy")])).toBeNull();
    expect(text(renderScreen(h(ReconnectNotice), { fill: (c: QueryClient) => c.setQueryData(keys.managedConnections, stopped.slice(0, 1)) })))
      .toContain("Etsy needs you to reconnect.");
  });
});
