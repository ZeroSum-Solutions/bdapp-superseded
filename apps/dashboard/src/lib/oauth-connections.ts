/** What an owner reads about Etsy, Klaviyo, Shippo and Faire (connections.md C-36..C-42). */
import { connectionRetentionLine, connectionToolkit, OAUTH_TOOLKITS, type OauthToolkit } from "@zs/contracts";
import { isApiError, type CancelManagedConnectResult, type ManagedConnection } from "./api";
import {
  buildConfirmErrorNotice, buildConnectErrorMessage, buildReturnNotice, CANCELLED_MESSAGE, type ReturnNotice,
} from "./calendar-sync";
import { currentConnections, DisconnectPendingError, NOTHING_WAITING_MESSAGE } from "./managed-connections";

interface Provider { account: string; reads: string }
const PROVIDERS: Readonly<Record<OauthToolkit, Provider>> = {
  etsy: { account: "shop", reads: "orders" },
  klaviyo: { account: "account", reads: "campaigns, lists and metrics" },
  shippo: { account: "account", reads: "shipments and tracking" },
  faire: { account: "brand", reads: "wholesale orders" },
};
export const toolkitName = (toolkit: string) => connectionToolkit(toolkit)?.displayName ?? toolkit;
export const upper = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;

/** The words every return, whatever its provider, can need. `null`: this tab does not know which one it was. */
export function returnWords(toolkit: OauthToolkit | null) {
  const name = toolkit ? toolkitName(toolkit) : "the service", Name = upper(name);
  const account = toolkit ? PROVIDERS[toolkit].account : "account";
  const reasons: Readonly<Record<string, string>> = {
    invalid_attempt: "That connect link expired or is not valid. Try again from this page.",
    browser_mismatch: "Finish connecting in the same browser you started in. Try again from this page.",
    attempt_changed: "That answer did not match the connection you started. Nothing was connected. Try again from this page.",
    forbidden: `Only an owner can connect ${name}. Nothing changed.`,
    rate_limited: "Too many tries. Wait a few minutes, then connect again.",
    conflict: `This ${account} changed while you were on ${name}. Check its status, then connect again if you need to.`,
    not_connected: `${Name} did not finish connecting. Nothing changed. Try again from this page.`,
    expired: "That connect link expired. Try again from this page.",
    provider_unavailable: `We could not reach ${name} to finish connecting. Try again in a minute.`,
    unavailable: "We could not reach the server to finish connecting. Try again in a minute.",
  };
  const connected = toolkit
    ? `${name} connected. Agents with a connections token can now read this ${account}'s ${PROVIDERS[toolkit].reads}.`
    : "Connected. Agents with a connections token can now read it.";
  const unknown = `${Name} could not be connected. Try again from this page.`;
  return {
    toolkit, connected, reasons, unknown,
    waiting: `Waiting for ${name} to finish connecting.`,
    timeout: `${Name} has not finished yet. Check again in a moment.`,
    staffError: `${Name} was not connected. Ask an owner to connect it.`,
    notice: (outcome: string | null, reason: string | null) => buildReturnNotice(outcome, reason, connected, reasons, unknown),
  };
}

export function oauthWords(toolkit: OauthToolkit) {
  const { account, reads } = PROVIDERS[toolkit], name = toolkitName(toolkit), back = returnWords(toolkit);
  const alreadyConnected = `This business already has a ${name} ${account} connected.`;
  const canRevoke = toolkit !== "shippo";
  /** C-34: ending a shop's connection erases the replies that quote its orders. */
  const erased = toolkit === "etsy" ? ["Replies drafted from its orders are erased here. Emails already sent stay sent."] : [];
  const removeIt = `To end the app's access, remove it in your ${name} settings.`;
  const revokeFailed = canRevoke
    ? `We deleted our key, but ${name} did not confirm it ended our access. ${removeIt}`
    : `We deleted our key. ${removeIt}`;
  return {
    ...back, name, account, reads, revokeFailed,
    description: `Let your agents read ${reads} from your ${name} ${account}. Nothing in it is changed.`,
    before: connectionRetentionLine(toolkit),
    disconnect: [
      canRevoke ? `Disconnecting deletes our key and asks ${name} to end our access.` : "Disconnecting deletes our key.",
      `Agents can no longer read this ${account}'s ${reads}.`,
      ...erased,
      canRevoke ? `If ${name} does not confirm, we tell you how to end the access yourself.` : removeIt,
    ],
    reconnect: [
      `Reconnect disconnects the current link first, then sends you to ${name} to approve the app again.`,
      `You confirm the ${account} again when you come back.`, ...erased,
    ],
    disconnecting: canRevoke ? `Deleting our key and asking ${name} to end our access.` : "Deleting our key.",
    readBlocked: `${name} is blocking agents from reading this ${account}. Check the app's permissions in your ${name} settings.`,
    reauthorize: (reason: ManagedConnection["reauthorizeReason"], offered: boolean) =>
      `${reason === "provider_status" ? `${name} says the connection needs approval again.` : `${name} no longer accepts the saved access.`} `
      + (offered ? `Agents cannot read this ${account}'s ${reads} until you reconnect it.`
        : `Agents cannot read this ${account}'s ${reads}. Reconnecting is not available here right now. You can still disconnect it.`),
    tokens: (n: number) => n === 0 ? "None can read it yet." : `${n} ${n === 1 ? "token" : "tokens"} can read this ${account}'s ${reads}.`,
    cancelNotice: (r: CancelManagedConnectResult): ReturnNotice => !r.cancelled ? { tone: "info", message: NOTHING_WAITING_MESSAGE } : r.revokeFailed
      ? { tone: canRevoke ? "error" : "info", message: `${CANCELLED_MESSAGE} ${revokeFailed}` } : { tone: "info", message: CANCELLED_MESSAGE },
    confirmError: (error: unknown) => buildConfirmErrorNotice(error, {
      grantChanged: "Another account is now waiting here. Nothing was connected. Check it before you connect.",
      conflict: back.reasons.conflict!, forbidden: back.reasons.forbidden!, fallback: back.unknown, alreadyConnected,
    }),
    connectError: (error: unknown) => buildConnectErrorMessage(error, {
      notFound: `${name} is not available here yet.`, forbidden: `Only an owner can connect ${name}.`,
      extra: (e) => e instanceof DisconnectPendingError ? `This ${account} is still disconnecting. Wait until it is done, then connect it again.`
        : isApiError(e, "rate_limited") ? back.reasons.rate_limited!
        : isApiError(e, "conflict") ? (e.reason === "already_connected" ? alreadyConnected : back.reasons.conflict!) : null,
    }),
  };
}

/** One card per offered toolkit, plus any that still has a connection or a waiting confirm, so it can always be ended. */
export const shownToolkits = (
  offered: readonly OauthToolkit[], connections: readonly ManagedConnection[], waiting: string | null,
): OauthToolkit[] => {
  const held = new Set([...currentConnections(connections).map((c) => c.toolkit), waiting]);
  return OAUTH_TOOLKITS.filter((t) => offered.includes(t) || held.has(t));
};
