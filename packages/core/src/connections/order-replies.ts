// Connections C-31, C-33: a drafted reply to "where is my order". The order goes only to the address that was matched or that a code confirmed (`assertOrderReplyAddress`).
import {
  APPROVAL_DEFAULT_MINUTES, Conflict, MAX_REPLY_LENGTH, NotFound, ORDER_REPLY_DRAFT_ACTION, TenantDenied, ValidationFailed,
  draftOrderReplyCommandSchema, draftOrderReplyOutputSchema, draftOrderReplyRequestSchema, orderRepliesQuerySchema, type ActionCommand, type ActionResult, type Fact,
  ETSY_TOOLKIT, FAIRE_TOOLKIT, SHOPIFY_TOOLKIT, type OrderLookupAnswer, type OrderRepliesOffer, type OrderStatus, type Permission,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { DispatchConfig } from "../actions/dispatch.js";
import { planGate } from "../billing/plan-gate.js";
import { readClock } from "../booking/slots.js";
import { readCompanyFacts } from "../business/facts.js";
import { pgErrCode, qAll, qFirst, qHit } from "../common.js";
import { actionHandler, createTarget, idInUse, rowOwned } from "../crm/rows.js";
import { keyedEnvelope, parseInput, parseKey } from "../edge/dispatch-util.js";
import { ConnectionsRefused } from "../edge/errors.js";
import { derivedId, orderReplyApprovalId } from "../edge/ids.js";
import type { EdgeDependencies } from "../edge/session.js";
import { SEND_REPLY_ACTION, currentEmail, requireEmail } from "../inbox/replies.js";
import { timestampToMicros } from "../reads/cursor.js";
import { linksOffered, liveLink, type LiveLink } from "./link-state.js";
import { runCharges } from "./limits.js";
import { chargeLimiter, tryConnector, withDeadline } from "./shared.js";

export const ORDER_REPLY_SUBJECT = "About your order", ORDER_REPLY_SUMMARY = `Send the reply "${ORDER_REPLY_SUBJECT}"`;
const NOT_MATCHED_TEXT = "We could not match that order number to this email address, so we cannot share any order details here."
  + " Please check the number in your order confirmation, and write to us from the email address you used to place the order.";
const MORE_TEXT = "There may be more to this order than this email shows. Write to us if something is missing.";
const PROGRESS: Readonly<Record<OrderStatus["progress"], string>> = Object.freeze({
  not_shipped: "It has not shipped yet.", preparing: "We are getting it ready to ship.", part_shipped: "Part of it has shipped.",
  shipped: "It has shipped.", on_hold: "It is on hold for now.", scheduled: "It is scheduled to ship later.",
  no_shipping_needed: "Nothing in it needs to be shipped.", unknown: "We cannot see a shipping status for it here.",
});
// Beside its shipments the order's own status is only about the part that is in none of them, so the two never disagree.
const REST: Readonly<Record<OrderStatus["progress"], string | null>> = Object.freeze({
  not_shipped: "Part of it has not shipped yet.", preparing: "Part of it is not ready to ship yet.",
  part_shipped: "Part of it has not shipped yet.", on_hold: "Part of it is on hold for now.",
  scheduled: "Part of it is scheduled to ship later.", shipped: null, no_shipping_needed: null, unknown: null,
});
const SHIPMENT: Readonly<Record<OrderStatus["shipments"][number]["status"], string>> = Object.freeze({
  preparing: "being prepared", shipped: "shipped", in_transit: "on its way", out_for_delivery: "out for delivery",
  ready_for_pickup: "ready for you to pick up", picked_up: "picked up", delivery_attempted: "the carrier tried to deliver it",
  delayed: "delayed", delivered: "delivered", problem: "the carrier reports a problem", unknown: "status not available",
});
function longDate(iso: string, timeZone: string | null): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "long", day: "numeric" }).format(new Date(iso));
  try { return format(timeZone ?? "UTC"); } catch { return format("UTC"); }
}
/** C-33: fixed wording. Nothing the customer wrote is in it, and an unmatched reply says nothing about any order. */
export function orderReplyBody(order: OrderStatus | null, business: string, timeZone: string | null): string {
  const close = `\n\n${[...(business.replace(/\s+/g, " ").trim() || "The team")].slice(0, 120).join("")}`;
  if (order === null) return `Hello,\n\n${NOT_MATCHED_TEXT}${close}`;
  const state = order.cancelled ? "This order was cancelled." : (order.shipments.length === 0 ? PROGRESS : REST)[order.progress];
  let body = `Hello,\n\nHere is what we have for your order ${order.name}, placed on ${longDate(order.placedAt, timeZone)}.`
    + (state === null ? "" : `\n\n${state}`);
  const room = MAX_REPLY_LENGTH - close.length - MORE_TEXT.length - 2;
  let more = order.truncated;
  for (const [i, s] of order.shipments.entries()) {
    const parcels = s.parcels.map((p) => [
      [p.carrier, p.trackingNumber && `tracking number ${p.trackingNumber}`].filter(Boolean).join(", "),
      p.trackingUrl && `Track it: ${p.trackingUrl}`].filter(Boolean).join("\n")).filter(Boolean);
    // Each of several parcels under its own number, so a link is never read as the one of the number above it.
    const lines = parcels.length < 2 ? parcels.map((p) => `\n${p}`) : parcels.map((p, j) => `\n\nParcel ${j + 1}:\n${p}`);
    // Whole shipments only: a cut link or number would be wrong.
    const next = `${body}\n\nShipment ${i + 1}: ${SHIPMENT[s.status]}.${lines.join("")}`;
    if (next.length > room) { more = true; break; }
    body = next;
  }
  return `${body}${more ? `\n\n${MORE_TEXT}` : ""}${close}`;
}

type Answered = Extract<OrderLookupAnswer, { outcome: "matched" | "not_matched" }>;
/** Handed over in the dispatch config, never in the payload: the action row keeps no order data (C-33). */
interface OrderReplyCheck {
  readonly replyEmail: string; readonly answer: Answered; readonly stores: readonly StoreMark[];
  /** C-44: set when Faire was asked. */ readonly link: LiveLink | undefined;
  /** C-46: a code was asked about, not the address. */ readonly codeId: string | undefined;
}
/** A store as it was before it was asked. An erasure moves the mark (C-34), so an answer from before it is not written after it. */
export interface StoreMark { readonly id: string; readonly mark: string }
interface Store extends StoreMark { readonly toolkit: string }
const MARK = `${timestampToMicros("updated_at")} AS mark`;
/** C-43: the business's stores that can say who placed an order. One that must be connected again counts: the order may be there. */
export const askable = (tx: Transaction, t: string, toolkits: readonly string[]) => qAll<Store>(tx, `SELECT id, toolkit, ${MARK} FROM connections
  WHERE tenant_id=$1 AND toolkit=ANY($2) AND tier=(CASE WHEN toolkit='${SHOPIFY_TOOLKIT}' THEN 'native' ELSE 'oauth' END) AND status IN ('active','reauthorize')
  ORDER BY toolkit`, [t, toolkits]);
/** Holds the store that answered, and refuses when it is gone or was marked since it was asked. */
export async function lockAskedStore(tx: Transaction, t: string, id: string, asked: readonly StoreMark[]): Promise<void> {
  const current = await qFirst<StoreMark>(tx, `SELECT id, ${MARK} FROM connections WHERE tenant_id=$1 AND id=$2 AND status='active' FOR SHARE`, [t, id]);
  if (!current) throw new Conflict("The store is no longer connected", { reason: "store_not_connected" });
  if (asked.find((s) => s.id === current.id)?.mark !== current.mark)
    throw new Conflict("The store changed during the lookup", { reason: "concurrent_update" });
}
const checked = (check: OrderReplyCheck): DispatchConfig => ({ orderReplyCheck: check });
const checkOf = (config: DispatchConfig): OrderReplyCheck => {
  const check = config["orderReplyCheck"] as OrderReplyCheck | undefined;
  if (!check) throw new ValidationFailed("An order reply is drafted only after an order lookup");
  return check;
};

const valueOf = <T>(fact: Fact<T>): T | null => (fact.status === "known" ? fact.value : null);

export const draftOrderReplyHandler = actionHandler(
  createTarget("inbox_replies", "inbox_reply", "reply", "An order reply needs an inbox_reply target"), draftOrderReplyCommandSchema,
  async ({ tx, command, binding: { tenantId: t, actorId }, clock, config, payload: p }) => {
    const { replyEmail, answer, stores, link, codeId } = checkOf(config), order = answer.outcome === "matched" ? answer : null;
    // The connection first: nothing that holds a connection's lock may wait for a draft that holds the contact's.
    if (order) await lockAskedStore(tx, t, order.connectionId, stores);
    // C-44: a Faire order rests on the link, so the link must be the one that was asked about, and still live.
    const linkId = order && link?.connectionId === order.connectionId ? link.id : null;
    if (linkId !== null && (await liveLink(tx, t, p.contactId, replyEmail, clock(), true))?.id !== linkId)
      throw new Conflict("The customer's link to the retailer changed during the lookup", { reason: "concurrent_update" });
    if (codeId !== p.codeId) throw new ValidationFailed("The code is not the one that was checked");
    // C-46: a code tells one order, once, to the address that it was checked for.
    if (codeId !== undefined && !(await qHit(tx, `UPDATE order_codes SET used_at=$6
        WHERE tenant_id=$1 AND id=$2 AND contact_id=$3 AND order_number=$4 AND reply_email=$5 AND used_at IS NULL AND expires_at > $6 RETURNING 1`,
      [t, codeId, p.contactId, p.orderNumber, replyEmail, clock()])))
      throw new Conflict("The code was used or ended during the lookup", { reason: "concurrent_update" });
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, p.contactId])))
      throw new TenantDenied("Contact is not owned by this tenant");
    // The worker compared this address. If it is no longer the customer's, the answer is about someone else.
    if ((await currentEmail(tx, t, p.contactId)) !== replyEmail)
      throw new Conflict("The customer's address changed during the lookup", { reason: "concurrent_update" });
    const { name, timeZone } = await readCompanyFacts(tx, t); // The one read of the business (business-profile.md BP-21).
    const text = orderReplyBody(order?.order ?? null, valueOf(name) ?? "", valueOf(timeZone));
    const now = clock();
    // A matched reply's first proposal has an ID made from the reply: that row is the address lock.
    const approvalId = order ? orderReplyApprovalId(t, p.replyId) : derivedId(t, command.idempotencyKey, "approval-record");
    try {
      await tx.query("INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at,buyer_link_id)"
        + " VALUES ($1,$2,$3,'email',$4,$5,$6,$7,$8)",
      [t, p.replyId, p.contactId, ORDER_REPLY_SUBJECT, text, actorId, now, linkId]);
    } catch (e) { if (pgErrCode(e) === "23505") throw idInUse("reply"); throw e; }
    await tx.query(
      `INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
       VALUES ($1,$2,$3,'inbox_reply',$4,$5,$6,$7,$8,$9)`,
      [t, approvalId, SEND_REPLY_ACTION, p.replyId, JSON.stringify({ replyId: p.replyId, destination: replyEmail }),
        ORDER_REPLY_SUMMARY, actorId, now, new Date(now.getTime() + APPROVAL_DEFAULT_MINUTES * 60_000)]);
    return {
      result: { replyId: p.replyId, approvalId, matched: order !== null, connectionId: order?.connectionId ?? null, orderId: order?.orderId ?? null },
      event: { type: ORDER_REPLY_DRAFT_ACTION, payload: { replyId: p.replyId, approvalId, contactId: p.contactId, matched: order !== null } },
    };
  });

/** C-43: which failure is told when several stores had one. */
export const FAILURES = ["off", "needs_reconnect", "permission_denied", "rate_limited", "busy", "unavailable", "not_connected"] as const;
export function refuse(outcome: (typeof FAILURES)[number]): never {
  switch (outcome) {
    case "off": throw new NotFound();
    case "not_connected": throw new Conflict("No store is connected", { reason: "store_not_connected" });
    case "needs_reconnect": throw new Conflict("The store must be connected again", { reason: "store_needs_reconnect" });
    case "permission_denied": throw new Conflict("The store does not let us read who placed an order", { reason: "order_access_denied" });
    case "rate_limited": throw new ConnectionsRefused("rate_limited", 10);
    default: throw new ConnectionsRefused("unavailable");
  }
}
/** C-43: one match is the answer. No match is said only when every store was read. */
export function oneAnswer(answers: readonly OrderLookupAnswer[]): Answered {
  const matches = answers.filter((a) => a.outcome === "matched");
  if (matches.length === 1) return matches[0]!;
  const failure = matches.length === 0 ? FAILURES.find((f) => answers.some((a) => a.outcome === f)) : undefined;
  return failure || answers.length === 0 ? refuse(failure ?? "not_connected") : { outcome: "not_matched" };
}
/** C-43, C-44: the kinds of store that the switches allow, or null when order replies are off. */
const offeredStores = (c: EdgeDependencies["connections"]): { readonly toolkits: readonly string[]; readonly faire: boolean } | null => {
  const toolkits = [...(c?.shopify ? [SHOPIFY_TOOLKIT] : []), ...(c?.oauthToolkits?.includes(ETSY_TOOLKIT) ? [ETSY_TOOLKIT] : [])], faire = linksOffered(c);
  return c?.orderReplies && (toolkits.length > 0 || faire) ? { toolkits, faire } : null;
};
/** C-46: the kinds of store that can have a code sent, or null when codes are off. */
export const codeStores = (c: EdgeDependencies["connections"]): readonly string[] | null => {
  const toolkits = c?.orderReplyCodes === true ? offeredStores(c)?.toolkits : undefined;
  return toolkits?.length ? toolkits : null;
};
/** Every store at once. A worker that did not answer is one store's failure: another may still have the order. */
export const askEach = <A extends { readonly outcome: string }>(stores: readonly { readonly toolkit: string }[], ask: (toolkit: string) => Promise<A>) =>
  Promise.all(stores.map((s): Promise<A | { readonly outcome: "unavailable" }> => tryConnector(ask(s.toolkit)).catch((e: unknown) => {
    if (e instanceof ConnectionsRefused) return { outcome: "unavailable" as const };
    throw e;
  })));
export const requireContact = async (tx: Transaction, t: string, contactId: string) => {
  if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, contactId])))
    throw new TenantDenied("Contact is not owned by this tenant");
};
/** The stores to ask about this customer. Faire counts only through a live link, and only the link's own connection. */
async function storesFor(tx: Transaction, t: string, contactId: string, email: string, offer: NonNullable<ReturnType<typeof offeredStores>>, now: Date) {
  const link = offer.faire ? await liveLink(tx, t, contactId, email, now) : undefined;
  const stores = await askable(tx, t, link ? [...offer.toolkits, FAIRE_TOOLKIT] : offer.toolkits);
  return { link, stores: stores.filter((s) => s.toolkit !== FAIRE_TOOLKIT || s.id === link?.connectionId) };
}
/** C-45: the draft's own conditions, read without asking a store. */
export const createOrderRepliesOffer = ({ deps, tenantId, read }: {
  readonly deps: EdgeDependencies; readonly tenantId: string;
  readonly read: <T>(p: Permission, work: (tx: Transaction) => Promise<T>) => Promise<T>;
}) => (query: unknown): Promise<OrderRepliesOffer> => {
  const { contactId, include } = parseInput(orderRepliesQuerySchema, query, "query");
  return read("inbox.drafts", async (tx) => {
    await requireContact(tx, tenantId, contactId);
    const offer = offeredStores(deps.connections), email = offer && await currentEmail(tx, tenantId, contactId);
    if (!offer || !email) return { offered: false };
    const now = new Date(readClock(deps.clock)), { stores } = await storesFor(tx, tenantId, contactId, email, offer, now);
    const withCodes = include === "codes" ? codeStores(deps.connections) : null;
    if (!withCodes || !stores.some((s) => withCodes.includes(s.toolkit))) return { offered: stores.length > 0 };
    const open = await qFirst<{ id: string; order_number: string; expires_at: Date }>(tx, `SELECT c.id, c.order_number, c.expires_at FROM order_codes c
      WHERE c.tenant_id=$1 AND c.contact_id=$2 AND c.reply_email=$3 AND c.used_at IS NULL AND c.expires_at > $4
        AND NOT EXISTS (SELECT 1 FROM order_codes n WHERE n.tenant_id=c.tenant_id AND n.contact_id=c.contact_id AND n.order_number=c.order_number AND (n.created_at, n.id) > (c.created_at, c.id))
      ORDER BY c.created_at DESC, c.id DESC LIMIT 1`, [tenantId, contactId, email, now]);
    return { offered: true, codes: { open: open ? { codeId: open.id, orderNumber: open.order_number, expiresAt: open.expires_at.toISOString() } : null } };
  });
};
/** C-46: one answer for a wrong, ended or used code and for an order that is gone. */
const codeNotConfirmed = () => new Conflict("The code was not confirmed", { reason: "code_not_confirmed" });
/** C-33: the lookup happens between two transactions, never inside one; a retry with the same key asks nobody. */
export function createOrderReplyDraft(host: {
  readonly deps: EdgeDependencies; readonly tenantId: string;
  readonly runWith: (config: DispatchConfig) => (command: ActionCommand) => Promise<ActionResult>;
  readonly read: <T>(p: Permission, work: (tx: Transaction) => Promise<T>) => Promise<T>;
}) {
  const { deps, tenantId, runWith, read } = host;
  return async (body: unknown, key: unknown, signal?: AbortSignal) => {
    const { code, codeId, ...asked } = parseInput(draftOrderReplyRequestSchema, body), req = { ...asked, ...(codeId === undefined ? {} : { codeId }) }, { id, ...rest } = keyedEnvelope(tenantId, parseKey(key), "inbox_reply");
    const finish = async (config: DispatchConfig) => parseInput(draftOrderReplyOutputSchema,
      await runWith(config)({ actionType: ORDER_REPLY_DRAFT_ACTION, ...rest, payload: { replyId: id, ...req } }), "result");
    const first = await read("inbox.drafts", async (tx) => {
      if (await qHit(tx, "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, rest.idempotencyKey])) return "replay";
      // Off is checked before anything is charged: a switched-off feature must not use up the business's limit.
      const offer = offeredStores(deps.connections);
      if (!offer) throw new NotFound();
      await requireContact(tx, tenantId, req.contactId);
      // The dispatcher checks the plan again. Here it saves a read of the store for a draft that cannot be written.
      await planGate(tx, tenantId, ORDER_REPLY_DRAFT_ACTION, new Date(readClock(deps.clock)));
      const replyEmail = await requireEmail(tx, tenantId, req.contactId);
      if (codeId !== undefined) {
        const withCodes = codeStores(deps.connections);
        if (!withCodes) throw new NotFound();
        // Saves a read of the store. The worker counts the check, and the draft's transaction decides.
        if (!(await qHit(tx, `SELECT 1 FROM order_codes WHERE tenant_id=$1 AND id=$2 AND contact_id=$3 AND order_number=$4 AND reply_email=$5
            AND used_at IS NULL AND expires_at > $6`, [tenantId, codeId, req.contactId, req.orderNumber, replyEmail, new Date(readClock(deps.clock))])))
          throw codeNotConfirmed();
        return { replyEmail, link: undefined, stores: await askable(tx, tenantId, withCodes) };
      }
      return { replyEmail, ...(await storesFor(tx, tenantId, req.contactId, replyEmail, offer, new Date(readClock(deps.clock)))) };
    });
    if (first === "replay") return finish({});
    const { replyEmail, stores, link } = first, { limiter, shopify, connector } = deps.connections!;
    if (stores.length === 0) return refuse("not_connected");
    await chargeLimiter(limiter, runCharges(tenantId), signal);
    const { orderNumber } = req, question = { tenantId, orderNumber, replyEmail }, until = withDeadline(signal);
    const ask = (toolkit: string): Promise<OrderLookupAnswer> => codeId !== undefined && code !== undefined
      ? toolkit === SHOPIFY_TOOLKIT ? shopify!.orderCodeCheck({ tenantId, codeId, code }, until)
        : connector.orderCodeCheck({ tenantId, codeId, code, toolkit: ETSY_TOOLKIT }, until)
      : toolkit === SHOPIFY_TOOLKIT ? shopify!.orderLookup(question, until)
      : toolkit === FAIRE_TOOLKIT ? connector.orderLookup({ tenantId, orderNumber, toolkit, buyerId: link!.buyerId }, until)
      : connector.orderLookup({ ...question, toolkit: ETSY_TOOLKIT }, until);
    const answer = oneAnswer(await askEach(stores, ask));
    if (codeId !== undefined && answer.outcome !== "matched") throw codeNotConfirmed();
    return finish(checked({ replyEmail, answer, stores, link, codeId }));
  };
}
