/** Demo order replies and the Faire link (connections.md C-33, C-44, C-45). */
import * as C from "@zs/contracts";
import { contactNotFound } from "../errors";
import type { BuyerLinkPreview, OrderReplyDraft, WriteOptions } from "../types";
import * as S from "./shared";

/** The one order that each demo store has. Any customer may ask about it, and any other number does not match. */
export const DEMO_ORDER = "1042", DEMO_FAIRE_ORDER = "FR7K2M9QXA";
const RETAILER = { id: "r_demojuniperlane", name: "Juniper Lane Gifts" }, LINK_MS = 365 * S.DAY_MS;
const NOT_MATCHED = "Hello,\n\nWe could not match that order number to this email address, so we cannot share any order details here."
  + " Please check the number in your order confirmation, and write to us from the email address you used to place the order.";

export interface DemoOrderControls { expireBuyerLink(contactId: string): void; moveBuyerAddress(contactId: string, email: string): void }
interface OrderCtx extends S.DemoCtx {
  hasContact(id: string): boolean; emailOf(id: string): string | null;
  stores(): { id: string; toolkit: string }[];
  addDraft(d: { contactId: string; subject: string; body: string }): C.ReplyRecord;
  withdraw(replyId: string): void;
}
type Link = { id: string; connectionId: string; email: string; linkedAt: string; expiresAt: string };

export function createDemoOrderReplies(ctx: OrderCtx) {
  const links = new Map<string, Link>(), moved = new Map<string, string>();
  const emailOf = (contactId: string) => moved.get(contactId) ?? ctx.emailOf(contactId);
  /** The address each reply may go to, and the link it was drafted through. */
  const drafts = new Map<string, { email: string; linkId: string | null }>();
  const faire = () => ctx.stores().find((s) => s.toolkit === C.FAIRE_TOOLKIT);
  const linkOf = (contactId: string): C.BuyerLink | null => {
    const l = links.get(contactId);
    if (!l || l.connectionId !== faire()?.id) return null;
    return {
      id: l.id, toolkit: C.FAIRE_TOOLKIT, buyer: RETAILER, email: l.email, linkedAt: l.linkedAt, expiresAt: l.expiresAt,
      status: l.expiresAt <= ctx.now().toISOString() ? "expired" : l.email === emailOf(contactId) ? "active" : "address_changed",
    };
  };
  const live = (contactId: string) => { const l = linkOf(contactId); return l?.status === "active" ? l : null; };
  const asked = (contactId: string) =>
    ctx.stores().filter((s) => s.toolkit === "shopify" || s.toolkit === C.ETSY_TOOLKIT || (s.toolkit === C.FAIRE_TOOLKIT && live(contactId)));
  const known = (contactId: string) => { if (!ctx.hasContact(contactId)) throw S.forbidden(); };
  const buyerOf = (contactId: string, orderNumber: string): BuyerLinkPreview => {
    known(contactId);
    const email = emailOf(contactId);
    if (!email) throw S.conflict("no_email");
    if (!faire()) throw S.conflict("store_not_connected");
    if (linkOf(contactId) && linkOf(contactId)!.status !== "expired") throw S.conflict("already_linked");
    if (orderNumber !== DEMO_FAIRE_ORDER) throw S.conflict("order_not_found");
    return { buyer: { ...RETAILER }, email };
  };
  return {
    locked: (replyId: string) => drafts.has(replyId),
    /** Null for a reply about no order, which may go to whatever address the customer has. */
    mayGoTo(reply: C.ReplyRecord, email: string): boolean {
      const d = drafts.get(reply.id);
      return !d || (d.email === email && (d.linkId === null || live(reply.contactId)?.id === d.linkId));
    },
    api: {
      async getOrderRepliesOffer(contactId: string): Promise<C.OrderRepliesOffer> {
        await ctx.wait(); known(contactId);
        return { offered: emailOf(contactId) !== null && asked(contactId).length > 0 };
      },
      draftOrderReply: (input: { contactId: string; orderNumber: string }, opts: WriteOptions): Promise<OrderReplyDraft> =>
        S.runMutation(ctx, "inbox.order-reply.draft", input, opts, C.draftOrderReplyRequestSchema, ({ contactId, orderNumber }) => {
          known(contactId);
          const email = emailOf(contactId), stores = asked(contactId);
          if (!email) throw S.conflict("no_email");
          if (stores.length === 0) throw S.conflict("store_not_connected");
          const store = stores.find((s) => orderNumber === (s.toolkit === C.FAIRE_TOOLKIT ? DEMO_FAIRE_ORDER : DEMO_ORDER));
          const reply = ctx.addDraft({
            contactId, subject: "About your order", body: store
              ? `Hello,\n\nHere is what we have for your order ${orderNumber}, placed on December 14, 2026.\n\nShipment 1: On its way.`
              : NOT_MATCHED,
          });
          if (store) drafts.set(reply.id, { email, linkId: store.toolkit === C.FAIRE_TOOLKIT ? live(contactId)!.id : null });
          return {
            replyId: reply.id, approvalId: ctx.newId(), matched: store !== undefined, connectionId: store?.id ?? null,
            orderId: !store ? null : store.toolkit === C.FAIRE_TOOLKIT ? `bo_${orderNumber.toLowerCase()}` : "5501042",
          };
        }),
      async getBuyerLink(contactId: string): Promise<C.BuyerLinkResponse> {
        await ctx.wait(); S.requireOwner(ctx.actor);
        if (!ctx.hasContact(contactId)) throw contactNotFound();
        return S.clone({ link: linkOf(contactId) });
      },
      async previewBuyerLink(contactId: string, orderNumber: string) {
        await ctx.wait(); S.requireOwner(ctx.actor);
        return buyerOf(contactId, ctx.parse(C.orderNumberSchema, orderNumber));
      },
      createBuyerLink: (contactId: string, input: { orderNumber: string; buyerId: string; email: string }, opts: WriteOptions): Promise<void> =>
        ctx.idempotent("connection.buyer-link.create", { contactId, ...input }, opts, () => {
          S.requireOwner(ctx.actor);
          const req = ctx.parse(C.createBuyerLinkRequestSchema, input), now = buyerOf(contactId, req.orderNumber);
          if (now.buyer.id !== req.buyerId || now.email !== req.email) throw S.conflict("concurrent_update");
          const at = ctx.now();
          links.set(contactId, {
            id: ctx.newId(), connectionId: faire()!.id, email: now.email, linkedAt: at.toISOString(), expiresAt: S.isoAt(at, LINK_MS),
          });
          return null;
        }).then(() => undefined),
      endBuyerLink: (contactId: string, linkId: string, opts: WriteOptions): Promise<void> =>
        ctx.idempotent("connection.buyer-link.end", { contactId, linkId }, opts, () => {
          S.requireOwner(ctx.actor);
          const link = linkOf(contactId);
          if (link?.id !== linkId) throw S.notFound();
          links.delete(contactId);
          for (const [replyId, d] of drafts) if (d.linkId === link.id) ctx.withdraw(replyId);
          return null;
        }).then(() => undefined),
      moveBuyerAddress(contactId: string, email: string) { moved.set(contactId, email); },
      expireBuyerLink(contactId: string) { S.findOwned(links, contactId).expiresAt = ctx.now().toISOString(); },
    },
  };
}
