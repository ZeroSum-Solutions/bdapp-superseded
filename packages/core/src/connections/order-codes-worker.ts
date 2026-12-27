// Connections C-46, worker side: a one-time code goes to the mailbox that an order was placed with, and is checked when it comes
// back. Only this file and the stores' own reads see the buyer's address. The code is never stored: it is made again to check it.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { OrderCodeSendAnswer, OrderLookupAnswer } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { readCompanyFacts } from "../business/facts.js";
import { qFirst, qHit, trimEndChar } from "../common.js";
import { parseOrThrow, postProvider, type Fetch } from "../delivery/http.js";
import type { ProviderSendOutcome } from "../delivery/provider.js";
import { classifyResendResponse, resendConfigSchema, type ResendConfig } from "../delivery/resend.js";
import type { FoundOrder, NoAnswer } from "./order-lookup.js";
import { MINUTE, withDeadline } from "./shared.js";

export const ORDER_CODE_SEND_MS = 15 * MINUTE, ORDER_CODE_MAX_ATTEMPTS = 10;
export interface OrderCodeRef { readonly tenantId: string; readonly codeId: string }
/** One store's own read of an order, with its checks around it (`askStore`). */
export type FindOrder = (input: { readonly tenantId: string; readonly orderNumber: string }, signal?: AbortSignal) => Promise<FoundOrder | NoAnswer>;
/** The mail service refused, failed or did not answer. IDs and a code, never an address. */
export interface OrderCodeReport { readonly kind: "order_code_mail"; readonly tenantId: string; readonly connectionId: string; readonly code: string }
export interface CodeMail { readonly to: string; readonly subject: string; readonly text: string; readonly idempotencyKey: string }
export type CodeMailer = (mail: CodeMail, signal: AbortSignal) => Promise<ProviderSendOutcome>;
export interface OrderCodes {
  send(ref: OrderCodeRef, find: FindOrder, signal?: AbortSignal): Promise<OrderCodeSendAnswer>;
  check(ref: OrderCodeRef & { readonly code: string }, find: FindOrder, signal?: AbortSignal): Promise<OrderLookupAnswer>;
}

/** Not `createResendProvider`: that one is for a business's messages, with an unsubscribe link and tags that name the delivery. */
export function createCodeMailer(deps: { readonly config: ResendConfig; readonly fetch?: Fetch }): CodeMailer {
  const cfg = parseOrThrow(resendConfigSchema, deps.config, "Invalid Resend config");
  const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init)), endpoint = `${trimEndChar(cfg.baseUrl)}/emails`;
  return (mail, signal) => postProvider(doFetch, endpoint, {
    method: "POST", body: JSON.stringify({ from: cfg.from, to: [mail.to], subject: mail.subject, text: mail.text }),
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json",
      "Idempotency-Key": mail.idempotencyKey, "User-Agent": "zs-business-delivery" },
  }, "resend", 64 * 1024, signal, classifyResendResponse);
}

export function orderCodeOf(key: Uint8Array, codeId: string, found: { readonly connectionId: string; readonly orderId: string; readonly placedBy: string }): string {
  const mac = createHmac("sha256", key).update(JSON.stringify([codeId, found.connectionId, found.orderId, found.placedBy])).digest();
  return (mac.readBigUInt64BE(0) % 100_000_000n).toString().padStart(8, "0");
}
function until(at: Date, timeZone: string | null): string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-US", {
    timeZone: zone, month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
  try { return format(timeZone ?? "UTC"); } catch { return format("UTC"); }
}
/** Fixed words. No order number and nothing the customer wrote: whoever asked may be a stranger to this mailbox. */
export function orderCodeMail(code: string, business: string, expiresAt: Date, timeZone: string | null): { readonly subject: string; readonly text: string } {
  const name = [...(business.replace(/[\p{Cc}\s]+/gu, " ").trim() || "The team")].slice(0, 120).join("");
  return {
    subject: `Your code from ${name}`,
    text: `Hello,\n\nSomeone wrote to ${name} about an order that was placed with this email address.`
      + `\n\nIf that was you, reply to ${name} in the same conversation with this code: ${code.slice(0, 4)} ${code.slice(4)}`
      + `\n\nThe code works once, until ${until(expiresAt, timeZone)}.`
      + `\n\nIf it was not you, ignore this email. Do not give the code to anyone.\n\n${name}`,
  };
}

interface Asked { readonly order_number: string; readonly reply_email: string }
export function createOrderCodes(deps: {
  /** Runs one short transaction as the service role. */ readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly clock: { now(): Date }; readonly key: Uint8Array; readonly mail: CodeMailer; readonly report: (e: OrderCodeReport) => void;
}): OrderCodes {
  const { service, key } = deps, now = () => new Date(readClock(deps.clock));
  if (key.length !== 32) throw new Error("The order code key must have 32 bytes");

  return {
    async send({ tenantId, codeId }, find, signal) {
      const at = now();
      const row = await service((tx) => qFirst<Asked & { expires_at: Date }>(tx, `SELECT order_number, reply_email, expires_at FROM order_codes
        WHERE tenant_id=$1 AND id=$2 AND used_at IS NULL AND expires_at > $3 AND created_at > $4`,
      [tenantId, codeId, at, new Date(at.getTime() - ORDER_CODE_SEND_MS)]));
      if (!row) return { outcome: "done" };
      const deadline = withDeadline(signal), found = await find({ tenantId, orderNumber: row.order_number }, deadline);
      if (found.outcome === "not_matched") return { outcome: "done" };
      if (found.outcome !== "found") return found;
      const { connectionId, orderId, placedBy } = found;
      // An order without an address has nobody to ask. One that was placed from the customer's own address needs no code.
      if (placedBy === null || placedBy === row.reply_email) return { outcome: "done" };
      // A code for an order that cannot be told would confirm nothing.
      if (found.order === null) return { outcome: "unavailable" };
      const report = (code: string) => deps.report({ kind: "order_code_mail", tenantId, connectionId, code });
      const { facts, suppressed } = await service(async (tx) => ({
        facts: await readCompanyFacts(tx, tenantId),
        suppressed: await qHit(tx, "SELECT 1 FROM suppressions WHERE tenant_id=$1 AND channel='email' AND address=$2", [tenantId, placedBy]),
      }));
      if (suppressed) { report("suppressed"); return { outcome: "done" }; }
      const { name, timeZone } = facts;
      const words = orderCodeMail(orderCodeOf(key, codeId, { connectionId, orderId, placedBy }), name.status === "known" ? name.value : "",
        row.expires_at, timeZone.status === "known" ? timeZone.value : null);
      // One key per store: two stores may both have an order with that number, for two buyers.
      const sent = await deps.mail({ to: placedBy, ...words, idempotencyKey: `${codeId}-${connectionId}` }, deadline);
      if (sent.status === "accepted") return { outcome: "done" };
      report(sent.code);
      return { outcome: sent.status === "rejected" ? "done" : "unavailable" };
    },
    async check({ tenantId, codeId, code }, find, signal) {
      // Counted before anything is compared, so checks at the same moment cannot get more tries.
      const row = await service((tx) => qFirst<Asked>(tx, `UPDATE order_codes SET attempts=attempts+1
        WHERE tenant_id=$1 AND id=$2 AND used_at IS NULL AND expires_at > $3 AND attempts < $4 RETURNING order_number, reply_email`,
      [tenantId, codeId, now(), ORDER_CODE_MAX_ATTEMPTS]));
      if (!row) return { outcome: "not_matched" };
      const found = await find({ tenantId, orderNumber: row.order_number }, signal);
      if (found.outcome !== "found") return found;
      const { connectionId, orderId, placedBy, order } = found;
      if (placedBy === null) return { outcome: "not_matched" };
      const wanted = Buffer.from(orderCodeOf(key, codeId, { connectionId, orderId, placedBy })), given = Buffer.from(code);
      if (wanted.length !== given.length || !timingSafeEqual(wanted, given)) return { outcome: "not_matched" };
      return order ? { outcome: "matched", connectionId, orderId, order } : { outcome: "unavailable" };
    },
  };
}
