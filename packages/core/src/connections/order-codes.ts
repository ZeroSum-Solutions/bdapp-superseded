// Connections C-46, API side: an owner has a one-time code sent to the mailbox an order was placed with. The answer never says
// whether there is such an order.
import {
  Conflict, ETSY_TOOLKIT, IdempotencyConflict, NotFound, ORDER_CODE_SEND_ACTION, SHOPIFY_TOOLKIT, TenantDenied, ValidationFailed,
  sendOrderCodeCommandSchema, sendOrderCodeOutputSchema, sendOrderCodeRequestSchema,
  type ActionCommand, type ActionResult, type OrderCodeSendAnswer, type Permission, type SendOrderCodeOutput,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler, DispatchConfig } from "../actions/dispatch.js";
import { planGate } from "../billing/plan-gate.js";
import { readClock } from "../booking/slots.js";
import { qFirst, qHit } from "../common.js";
import { actionHandler, lockKey, ownedTarget, rowOwned } from "../crm/rows.js";
import { keyedEnvelope, parseInput, parseKey } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import type { EdgeDependencies } from "../edge/session.js";
import { currentEmail, requireEmail } from "../inbox/replies.js";
import { runCharges } from "./limits.js";
import { FAILURES, askEach, askable, codeStores, refuse, requireContact } from "./order-replies.js";
import { DAY, MINUTE, chargeLimiter, withDeadline } from "./shared.js";

export const ORDER_CODE_TERM_MS = DAY, ORDER_CODES_PER_DAY = Object.freeze({ customer: 3, order: 3, business: 20 });
/** The worker sends nothing for a code that is older (C-46), so a late retry does not ask. */
const ASK_MS = 15 * MINUTE;
/** What was asked for. In the dispatch config, never in the payload: the action row keeps no number and no address. */
interface OrderCodeAsked { readonly orderNumber: string; readonly replyEmail: string }

export const sendOrderCodeHandler: ActionHandler = actionHandler(
  ownedTarget("crm_contacts", "contact", "An order code needs a contact target"), sendOrderCodeCommandSchema,
  async ({ tx, command, binding: { tenantId: t, actorId }, clock, config, payload: { codeId, contactId } }) => {
    const asked = config["orderCode"] as OrderCodeAsked | undefined;
    if (!asked) throw new ValidationFailed("An order code is sent only from its own route");
    if (command.target.id !== contactId) throw new ValidationFailed("Target must name the customer");
    await lockKey(tx, `order-codes:${t}`); // Two at once must not both be the last one of the day.
    if (!(await rowOwned(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, contactId])))
      throw new TenantDenied("Contact is not owned by this tenant");
    if ((await currentEmail(tx, t, contactId)) !== asked.replyEmail)
      throw new Conflict("The customer's address changed", { reason: "concurrent_update" });
    const now = clock(), expiresAt = new Date(now.getTime() + ORDER_CODE_TERM_MS);
    const used = (await qFirst<{ customer: number; same_order: number; business: number }>(tx,
      `SELECT count(*) FILTER (WHERE contact_id=$2)::int AS customer, count(*) FILTER (WHERE order_number=$3)::int AS same_order, count(*)::int AS business
         FROM order_codes WHERE tenant_id=$1 AND created_at > $4`, [t, contactId, asked.orderNumber, new Date(now.getTime() - DAY)]))!;
    if (used.customer >= ORDER_CODES_PER_DAY.customer || used.same_order >= ORDER_CODES_PER_DAY.order || used.business >= ORDER_CODES_PER_DAY.business)
      throw new Conflict("Too many codes were sent today", { reason: "too_many_codes" });
    await tx.query(`INSERT INTO order_codes (tenant_id,id,contact_id,order_number,reply_email,created_by,created_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [t, codeId, contactId, asked.orderNumber, asked.replyEmail, actorId, now, expiresAt]);
    return {
      result: { codeId, expiresAt: expiresAt.toISOString() },
      event: { type: ORDER_CODE_SEND_ACTION, payload: { codeId, contactId } },
    };
  });

/** The row is written first and the stores are asked after it, so a retry with the same key asks again and makes no second code. */
export function createOrderCodeSend({ deps, tenantId, runWith, read }: {
  readonly deps: EdgeDependencies; readonly tenantId: string;
  readonly runWith: (config: DispatchConfig) => (command: ActionCommand) => Promise<ActionResult>;
  readonly read: <T>(p: Permission, work: (tx: Transaction) => Promise<T>) => Promise<T>;
}) {
  return async (body: unknown, key: unknown, signal?: AbortSignal): Promise<SendOrderCodeOutput> => {
    const now = () => new Date(readClock(deps.clock));
    const first = await read("approve", async (tx) => {
      const toolkits = codeStores(deps.connections);
      if (!toolkits) throw new NotFound();
      const req = parseInput(sendOrderCodeRequestSchema, body), idempotencyKey = parseKey(key);
      const stores = await askable(tx, tenantId, toolkits);
      if (await qHit(tx, "SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, idempotencyKey]))
        return { req, idempotencyKey, stores, config: {} };
      await requireContact(tx, tenantId, req.contactId);
      await planGate(tx, tenantId, ORDER_CODE_SEND_ACTION, now());
      const replyEmail = await requireEmail(tx, tenantId, req.contactId);
      if (stores.length === 0) return refuse("not_connected");
      const asked: OrderCodeAsked = { orderNumber: req.orderNumber, replyEmail };
      return { req, idempotencyKey, stores, config: { orderCode: asked } };
    });
    const { req: { contactId, orderNumber }, idempotencyKey, stores, config } = first, codeId = derivedId(tenantId, idempotencyKey, "order-code");
    const { limiter, shopify, connector } = deps.connections!;
    await chargeLimiter(limiter, runCharges(tenantId), signal);
    const { id: _id, ...rest } = keyedEnvelope(tenantId, idempotencyKey, "contact", contactId);
    const out = parseInput(sendOrderCodeOutputSchema,
      await runWith(config)({ actionType: ORDER_CODE_SEND_ACTION, ...rest, payload: { codeId, contactId } }), "result");
    const row = await read("approve", (tx) => qFirst<{ order_number: string; created_at: Date; used_at: Date | null }>(tx,
      "SELECT order_number, created_at, used_at FROM order_codes WHERE tenant_id=$1 AND id=$2", [tenantId, codeId]));
    // The action does not name the number, so a repeated key with another one is told apart here, for as long as the row is there.
    if (row && row.order_number !== orderNumber) throw new IdempotencyConflict("This Idempotency-Key was used for another request");
    if (!row || row.used_at !== null || now().getTime() - row.created_at.getTime() >= ASK_MS) return out;
    if (stores.length === 0) return refuse("not_connected");
    const until = withDeadline(signal), answers = await askEach<OrderCodeSendAnswer>(stores, (toolkit) => toolkit === SHOPIFY_TOOLKIT
      ? shopify!.orderCodeSend({ tenantId, codeId }, until) : connector.orderCodeSend({ tenantId, codeId, toolkit: ETSY_TOOLKIT }, until));
    // Told even when another store had no trouble: the order may be in the one that could not be read.
    const failure = FAILURES.find((f) => answers.some((a) => a.outcome === f));
    return failure ? refuse(failure) : out;
  };
}
