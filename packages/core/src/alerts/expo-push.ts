// Expo's push service (approvals.md A-21): one message to the owner app on one phone, and later what became of it.
import { appPushTokenSchema, type AlertMessage } from "@zs/contracts";
import { asObj, readLimitedJson } from "../common.js";
import type { PushAnswer } from "./web-push.js";

const API = "https://exp.host/--/api/v2/push/";
/** The Android channel that the app makes before it asks for a token. */
const CHANNEL = "approvals", TICKET = /^[A-Za-z0-9-]{1,100}$/;
/** Expo's `message` holds the phone's token, so only a code that is known here leaves this file. */
const CODES = ["DeviceNotRegistered", "MessageTooBig", "MessageRateExceeded", "MismatchSenderId", "InvalidCredentials", "DeveloperError", "ExpoError", "ProviderError"] as const;
export type ExpoPushError = (typeof CODES)[number] | "other";
const errorOf = (entry: Record<string, unknown>): ExpoPushError => CODES.find((c) => c === asObj(entry.details)?.error) ?? "other";

export interface AppPushAnswer extends PushAnswer { readonly ticket?: string; readonly error?: ExpoPushError }
export type Receipt = "ok" | ExpoPushError;
export interface AppPush {
  send(token: string, message: AlertMessage, ttlSeconds: number): Promise<AppPushAnswer>;
  /** The receipts that Expo has so far. Null when it gave no usable answer. */
  receipts(tickets: readonly string[]): Promise<ReadonlyMap<string, Receipt> | null>;
}
/** The same words as the browser's service worker shows (`apps/dashboard/public/sw.js`). */
export const alertTitle = (count: number) => count === 1 ? "An approval is waiting for you" : `${count} approvals are waiting for you`;

export function createExpoPush(cfg: {
  readonly accessToken?: string; readonly fetch: (url: string, init: RequestInit) => Promise<Response>; readonly timeoutMs: number;
}): AppPush {
  const post = async (path: "send" | "getReceipts", body: unknown) => {
    const res = await cfg.fetch(API + path, {
      method: "POST", body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: { Accept: "application/json", "Content-Type": "application/json", ...(cfg.accessToken ? { Authorization: `Bearer ${cfg.accessToken}` } : {}) },
    });
    if (res.status === 200) return { status: 200, data: asObj(await readLimitedJson(res).catch(() => null))?.data };
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, data: undefined };
  };
  return {
    async send(to, message, ttl) {
      if (!appPushTokenSchema.safeParse(to).success) return { outcome: "refused", status: null };
      try {
        const { status, data } = await post("send", [{ to, title: alertTitle(message.count), data: message, ttl, priority: "high", sound: "default", channelId: CHANNEL }]);
        if (status !== 200) return { outcome: status < 500 || status === 503 ? "refused" : "unknown", status };
        const ticket = Array.isArray(data) && data.length === 1 ? asObj(data[0]) : undefined;
        if (ticket?.status === "ok" && typeof ticket.id === "string" && TICKET.test(ticket.id)) return { outcome: "sent", status, ticket: ticket.id };
        if (ticket?.status !== "error") return { outcome: "unknown", status };
        const error = errorOf(ticket);
        return { outcome: error === "DeviceNotRegistered" ? "gone" : "refused", status, error };
      } catch { return { outcome: "unknown", status: null }; }
    },
    async receipts(tickets) {
      try {
        const data = asObj((await post("getReceipts", { ids: tickets })).data);
        if (!data) return null;
        return new Map(tickets.flatMap((id): [string, Receipt][] => {
          const receipt = Object.hasOwn(data, id) ? asObj(data[id]) : undefined;
          return receipt?.status === "ok" ? [[id, "ok"]] : receipt?.status === "error" ? [[id, errorOf(receipt)]] : [];
        }));
      } catch { return null; }
    },
  };
}
