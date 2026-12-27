// Connections C-44: an owner ties a customer to a Faire retailer. Faire names no buyer's address, so this stands in for C-31's match.
// The two actions; buyer-link-session.ts asks Faire and dispatches them.
import {
  BUYER_LINK_CREATE_ACTION, BUYER_LINK_END_ACTION, Conflict, NotFound, ValidationFailed, createBuyerLinkCommandSchema, endBuyerLinkCommandSchema,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { pgErrCode, pgErrConstraint, qAll, qFirst } from "../common.js";
import { actionHandler, ownedTarget } from "../crm/rows.js";
import { currentEmail, lockReplyProposals } from "../inbox/replies.js";
import { endLink } from "./link-state.js";
import { lockAskedStore, type StoreMark } from "./order-replies.js";

export const LINK_ENDED_NOTE = "The customer's link to the retailer was ended";
const LINK_MONTHS = 12;
const WRONG_TARGET = "Buyer link actions require a contact target";

/** Handed over in the dispatch config, never in the payload: the action row names no retailer and no address. */
export interface BuyerLinkCheck { readonly buyer: { readonly id: string; readonly name: string }; readonly email: string; readonly store: StoreMark }
const alreadyLinked = () => new Conflict("This customer is already linked to a retailer", { reason: "already_linked" });
export const linkChanged = (what: string) => new Conflict(`${what} changed since you were shown it; look the order up again`, { reason: "concurrent_update" });

export const createBuyerLinkHandler = actionHandler(ownedTarget("crm_contacts", "contact", WRONG_TARGET), createBuyerLinkCommandSchema,
  async ({ tx, binding: { tenantId: t, actorId }, clock, config, payload: p }) => {
    const check = config["buyerLinkCheck"] as BuyerLinkCheck | undefined;
    if (!check) throw new ValidationFailed("A buyer link is made only after an order lookup");
    // Connection, link, contact: the order in which a draft takes them.
    await lockAskedStore(tx, t, p.connectionId, [check.store]);
    const old = await qFirst<{ id: string; expires_at: Date }>(tx,
      "SELECT id, expires_at FROM buyer_links WHERE tenant_id=$1 AND contact_id=$2 AND ended_at IS NULL FOR UPDATE", [t, p.contactId]);
    if (old && old.expires_at > clock()) throw alreadyLinked();
    if (old) await endLink(tx, t, old.id, clock(), actorId, "replaced");
    await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, p.contactId]);
    if ((await currentEmail(tx, t, p.contactId)) !== check.email) throw linkChanged("The customer's address");
    const now = clock(), expires = new Date(now);
    expires.setUTCMonth(expires.getUTCMonth() + LINK_MONTHS);
    await tx.query(`INSERT INTO buyer_links (tenant_id,id,contact_id,connection_id,buyer_id,buyer_name,contact_email,linked_by,linked_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [t, p.linkId, p.contactId, p.connectionId, check.buyer.id, check.buyer.name, check.email, actorId, now, expires]);
    return { result: { ...p }, event: { type: BUYER_LINK_CREATE_ACTION, payload: { ...p } } };
  }, { mapError: (e) => pgErrCode(e) === "23505" && pgErrConstraint(e) === "buyer_links_one_per_contact" ? alreadyLinked() : undefined });

export const endBuyerLinkHandler = actionHandler(ownedTarget("crm_contacts", "contact", WRONG_TARGET), endBuyerLinkCommandSchema,
  async ({ tx, binding: { tenantId: t, actorId }, clock, payload: p }) => {
    // The connection first, whatever its state: a disconnect and an erasure hold it and then take the proposals before the links.
    const seen = await qFirst<{ connection_id: string }>(tx,
      "SELECT connection_id FROM buyer_links WHERE tenant_id=$1 AND contact_id=$2 AND id=$3 AND ended_at IS NULL", [t, p.contactId, p.linkId]);
    if (seen) await tx.query("SELECT 1 FROM connections WHERE tenant_id=$1 AND id=$2 FOR SHARE", [t, seen.connection_id]);
    // Only the link the owner named: one made since was not on their screen, and may belong to a connection that is not held here.
    const link = seen && await qFirst<{ id: string }>(tx,
      "SELECT id FROM buyer_links WHERE tenant_id=$1 AND id=$2 AND ended_at IS NULL FOR UPDATE", [t, p.linkId]);
    if (!link) throw new NotFound("This link has already ended");
    const now = clock();
    await endLink(tx, t, link.id, now, actorId, "unlinked");
    // No reply can be drafted through it any more. The ones that were lose every proposal, also one that is being made now.
    const replies = (await qAll<{ id: string }>(tx, "SELECT id FROM inbox_replies WHERE tenant_id=$1 AND buyer_link_id=$2", [t, link.id])).map((r) => r.id);
    await lockReplyProposals(tx, t, replies);
    await tx.query(`UPDATE approvals SET status='revoked', revoked_by=$3, revoked_at=$4, revoke_note=$5
      WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=ANY($2::uuid[]) AND status IN ('pending','approved')`,
    [t, replies, actorId, now, LINK_ENDED_NOTE]);
    const ids = { contactId: p.contactId, linkId: link.id };
    return { result: ids, event: { type: BUYER_LINK_END_ACTION, payload: ids } };
  });

export const buyerLinkHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [BUYER_LINK_CREATE_ACTION]: createBuyerLinkHandler, [BUYER_LINK_END_ACTION]: endBuyerLinkHandler,
});
