// Connections C-44: whether an owner's link between a customer and a Faire retailer still stands. Read by the draft and by every later step of a reply.
import { BUYER_LINK_CREATE_ACTION, BUYER_LINK_END_ACTION, FAIRE_TOOLKIT } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qFirst } from "../common.js";
import { derivedId } from "../edge/ids.js";
import type { EdgeDependencies } from "../edge/session.js";

/** C-44: both switches and the toolkit, else Faire is never asked about an order. */
export const linksOffered = (c: EdgeDependencies["connections"]): boolean =>
  c?.orderReplies === true && c.orderReplyLinks === true && c.oauthToolkits?.includes(FAIRE_TOOLKIT) === true;

/** Of the link `l` and its connection `c`, at `$now`. A connection that must be connected again is still the active one. */
const standing = (now: string) => `l.ended_at IS NULL AND l.expires_at > ${now} AND c.status IN ('active','reauthorize')`;

export interface LiveLink { readonly id: string; readonly connectionId: string; readonly buyerId: string }
/** The contact's link, if it is live for this address. `hold` keeps it from being ended until this transaction is over. */
export const liveLink = (tx: Transaction, t: string, contactId: string, email: string, now: Date, hold = false): Promise<LiveLink | undefined> =>
  qFirst<LiveLink>(tx, `SELECT l.id, l.connection_id AS "connectionId", l.buyer_id AS "buyerId"
      FROM buyer_links l JOIN connections c ON c.tenant_id=l.tenant_id AND c.id=l.connection_id
     WHERE l.tenant_id=$1 AND l.contact_id=$2 AND l.contact_email=$3 AND ${standing("$4")}${hold ? " FOR SHARE OF l" : ""}`, [t, contactId, email, now]);

/** True for a reply that was drafted through no link, and for a message that is no reply. The address is the caller's to compare. */
export const replyLinkStands = async (tx: Transaction, t: string, replyId: string, now: Date): Promise<boolean> =>
  (await qFirst<{ stands: boolean }>(tx, `SELECT (r.buyer_link_id IS NULL OR coalesce(${standing("$3")}, false)) AS stands
      FROM inbox_replies r LEFT JOIN buyer_links l ON l.tenant_id=r.tenant_id AND l.id=r.buyer_link_id
      LEFT JOIN connections c ON c.tenant_id=l.tenant_id AND c.id=l.connection_id
     WHERE r.tenant_id=$1 AND r.id=$2`, [t, replyId, now]))?.stands !== false;

/** Who ends a link when no member does. */
const enderOf = (t: string) => derivedId(t, "buyer-link-ender", "actor");
type EndReason = "unlinked" | "replaced" | "disconnected" | "erased";
/** An ended link keeps who made it and when, and nothing about the retailer or the address. */
const END = "UPDATE buyer_links SET buyer_id=NULL, buyer_name=NULL, contact_email=NULL, ended_at=greatest($3::timestamptz, linked_at), ended_by=$4, end_reason=$5"
  + " WHERE tenant_id=$1 AND ended_at IS NULL";
export const endLink = (tx: Transaction, t: string, id: string, now: Date, actorId: string, reason: EndReason) =>
  tx.query(`${END} AND id=$2`, [t, id, now, actorId, reason]);
/** C-34: a caller may have put the retailer or the address in the key of the action that made or ended a link. Any key but a UUID goes. */
const redactKeys = (tx: Transaction, t: string, where: string, value: string) => tx.query(`UPDATE actions a SET idempotency_key='redacted:' || a.id
   WHERE a.tenant_id=$1 AND a.action_type=ANY($3) AND a.idempotency_key !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     AND a.result->>'linkId' IN (SELECT l.id::text FROM buyer_links l WHERE l.tenant_id=$1 AND ${where})`,
[t, value, [BUYER_LINK_CREATE_ACTION, BUYER_LINK_END_ACTION]]);
/** C-34: with the connection. Its caller holds the connection's lock and has erased the replies. */
export const endLinksOfConnection = async (tx: Transaction, t: string, connectionId: string, now: Date): Promise<number> => {
  await redactKeys(tx, t, "l.connection_id=$2", connectionId);
  return (await tx.query(`${END} AND connection_id=$2`, [t, connectionId, now, enderOf(t), "disconnected" satisfies EndReason])).rowCount ?? 0;
};
/** C-34: for a buyer who asked to be erased. */
export const endLinksOfAddress = async (tx: Transaction, t: string, email: string, now: Date): Promise<number> => {
  await redactKeys(tx, t, "l.contact_email=$2 AND l.ended_at IS NULL", email);
  return (await tx.query(`${END} AND contact_email=$2`, [t, email, now, enderOf(t), "erased" satisfies EndReason])).rowCount ?? 0;
};
