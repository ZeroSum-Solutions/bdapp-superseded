// Connections C-44: the owner's four routes for the link between a customer and a Faire retailer. Faire is asked here, outside any transaction.
import {
  BUYER_LINK_CREATE_ACTION, BUYER_LINK_END_ACTION, Conflict, FAIRE_TOOLKIT, IdempotencyConflict, NotFound, TenantDenied, buyerLinkResponseSchema,
  createBuyerLinkOutputSchema, createBuyerLinkRequestSchema, endBuyerLinkOutputSchema, endBuyerLinkRequestSchema, previewBuyerLinkRequestSchema,
  previewBuyerLinkResponseSchema, uuidSchema, type OrderBuyerAnswer,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { DispatchConfig } from "../actions/dispatch.js";
import { planGate } from "../billing/plan-gate.js";
import { readClock } from "../booking/slots.js";
import { qFirst, qHit } from "../common.js";
import { rowOwned } from "../crm/rows.js";
import { keyedEnvelope, parseId, parseInput, parseKey } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import { memberDispatch, type EdgeDependencies, type Principal } from "../edge/session.js";
import { currentEmail, requireEmail } from "../inbox/replies.js";
import { requireMember } from "../members/access.js";
import { linkChanged, type BuyerLinkCheck } from "./buyer-links.js";
import { bodyOf } from "./edge.js";
import { runCharges } from "./limits.js";
import { linksOffered } from "./link-state.js";
import { askable, refuse, type StoreMark } from "./order-replies.js";
import { chargeLimiter, tryConnector, withDeadline } from "./shared.js";

export function createBuyerLinkSession(deps: EdgeDependencies, principal: Principal) {
  const tenantId = uuidSchema.parse(principal.tenantId), actorId = uuidSchema.parse(principal.actorId);
  const now = () => new Date(readClock(deps.clock));
  const connections = () => { if (!deps.connections || !linksOffered(deps.connections)) throw new NotFound(); return deps.connections; };
  const run = (config: DispatchConfig) => memberDispatch(deps, { tenantId, actorId }, config);
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, async (tx) => {
    await requireMember(tx, tenantId, actorId, "integrations");
    return work(tx);
  });
  /** What must hold before Faire is asked. */
  const ready = async (tx: Transaction, contactId: string) => {
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, contactId])))
      throw new TenantDenied("Contact is not owned by this tenant");
    await planGate(tx, tenantId, BUYER_LINK_CREATE_ACTION, now());
    const email = await requireEmail(tx, tenantId, contactId), [store] = await askable(tx, tenantId, [FAIRE_TOOLKIT]);
    return store ? { email, store } : refuse("not_connected");
  };
  const ask = async (orderNumber: string, store: StoreMark, signal?: AbortSignal): Promise<Extract<OrderBuyerAnswer, { outcome: "matched" }>> => {
    const { limiter, connector } = connections();
    await chargeLimiter(limiter, runCharges(tenantId), signal);
    const answer = await tryConnector(connector.orderBuyer({ tenantId, toolkit: FAIRE_TOOLKIT, orderNumber }, withDeadline(signal)));
    if (answer.outcome === "not_matched") throw new Conflict("The store has no order with that number", { reason: "order_not_found" });
    if (answer.outcome !== "matched") return refuse(answer.outcome);
    if (answer.connectionId !== store.id) throw linkChanged("The store");
    return answer;
  };

  return {
    /** Shows an owner whose order it is. Writes nothing. */
    async preview(contactParam: unknown, body: unknown, signal?: AbortSignal) {
      connections();
      const { orderNumber, email, store } = await read(async (tx) => {
        const contactId = parseId(contactParam, "contact ID"), req = parseInput(previewBuyerLinkRequestSchema, bodyOf(body));
        return { ...req, ...(await ready(tx, contactId)) };
      });
      const answer = await ask(orderNumber, store, signal);
      return parseInput(previewBuyerLinkResponseSchema, { buyer: { id: answer.buyerId, name: answer.buyerName }, email }, "result");
    },
    async create(contactParam: unknown, body: unknown, key: unknown, signal?: AbortSignal) {
      connections();
      const first = await read(async (tx) => {
        const contactId = parseId(contactParam, "contact ID"), req = parseInput(createBuyerLinkRequestSchema, bodyOf(body)), idempotencyKey = parseKey(key);
        const replay = await qHit(tx, "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, idempotencyKey]);
        return { contactId, req, idempotencyKey, asked: replay ? null : await ready(tx, contactId) };
      });
      const { contactId, req, idempotencyKey, asked } = first, linkId = derivedId(tenantId, idempotencyKey, "buyer-link");
      const other = () => new IdempotencyConflict("This Idempotency-Key was used for another request");
      const written = () => read((tx) => qFirst<{ contact_id: string; connection_id: string; buyer_id: string | null; contact_email: string | null }>(tx,
        "SELECT contact_id, connection_id, buyer_id, contact_email FROM buyer_links WHERE tenant_id=$1 AND id=$2", [tenantId, linkId]));
      let connectionId: string, config: DispatchConfig = {};
      if (asked) {
        if (asked.email !== req.email) throw linkChanged("The customer's address");
        const answer = await ask(req.orderNumber, asked.store, signal);
        if (answer.buyerId !== req.buyerId) throw linkChanged("The order's retailer");
        connectionId = asked.store.id;
        const check: BuyerLinkCheck = { buyer: { id: answer.buyerId, name: answer.buyerName }, email: asked.email, store: asked.store };
        config = { buyerLinkCheck: check };
      } else {
        const link = await written();
        if (!link || link.contact_id !== contactId) throw other();
        connectionId = link.connection_id;
      }
      const { id: _id, ...rest } = keyedEnvelope(tenantId, idempotencyKey, "contact", contactId);
      const out = parseInput(createBuyerLinkOutputSchema,
        await run(config)({ actionType: BUYER_LINK_CREATE_ACTION, ...rest, payload: { linkId, contactId, connectionId } }), "result");
      // The action names no retailer and no address, so a repeated key with others is told apart here, for as long as the link has them.
      const link = await written();
      if (link?.buyer_id != null && (link.buyer_id !== req.buyerId || link.contact_email !== req.email)) throw other();
      return out;
    },
    async get(contactParam: unknown) {
      connections();
      return read(async (tx) => {
        const contactId = parseId(contactParam, "contact ID");
        if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, contactId])))
          throw new TenantDenied("Contact is not owned by this tenant");
        const l = await qFirst<{ id: string; buyer_id: string; buyer_name: string; contact_email: string; linked_at: Date; expires_at: Date }>(tx,
          `SELECT l.id, l.buyer_id, l.buyer_name, l.contact_email, l.linked_at, l.expires_at FROM buyer_links l
             JOIN connections c ON c.tenant_id=l.tenant_id AND c.id=l.connection_id AND c.status IN ('active','reauthorize')
            WHERE l.tenant_id=$1 AND l.contact_id=$2 AND l.ended_at IS NULL`, [tenantId, contactId]);
        const status = !l ? null : l.expires_at <= now() ? "expired"
          : l.contact_email !== (await currentEmail(tx, tenantId, contactId)) ? "address_changed" : "active";
        return parseInput(buyerLinkResponseSchema, { link: l ? {
          id: l.id, toolkit: FAIRE_TOOLKIT, buyer: { id: l.buyer_id, name: l.buyer_name }, email: l.contact_email,
          linkedAt: l.linked_at.toISOString(), expiresAt: l.expires_at.toISOString(), status } : null }, "result");
      });
    },
    async end(contactParam: unknown, body: unknown, key: unknown) {
      connections();
      const { contactId, linkId, idempotencyKey } = await read(async () => ({ contactId: parseId(contactParam, "contact ID"),
        ...parseInput(endBuyerLinkRequestSchema, bodyOf(body)), idempotencyKey: parseKey(key) }));
      const { id: _id, ...rest } = keyedEnvelope(tenantId, idempotencyKey, "contact", contactId);
      return parseInput(endBuyerLinkOutputSchema, await run({})({ actionType: BUYER_LINK_END_ACTION, ...rest, payload: { contactId, linkId } }), "result");
    },
  };
}
