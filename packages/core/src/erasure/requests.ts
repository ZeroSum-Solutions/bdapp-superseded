// data-retention.md DR-5, DR-6, DR-12 to DR-14: an owner asks for a deletion, or takes it back, and the worker writes its receipt. Nothing is erased here.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { qFirst, qHit } from "../common.js";
import { actionHandler, clockInstant, countRows, iso, lockKey, notErased, tenantVisible } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { erasureActorId, type ErasureCounts } from "./customer.js";

const HOUR_MS = 3_600_000, OPEN = "status IN ('waiting','erasing')";
const COLS = "id, scope, contact_id, status, requested_at, due_at";
interface Row {
  id: string; scope: C.ErasureRequest["scope"]; contact_id: string | null; status: C.ErasureRequest["status"]; requested_at: Date; due_at: Date;
}
const view = (r: Row): C.ErasureRequest => ({
  id: r.id, scope: r.scope, contactId: r.contact_id, status: r.status, requestedAt: iso(r.requested_at), dueAt: iso(r.due_at),
});
/** The open deletion of one customer, or of the business for a null contact. */
export async function openErasure(tx: Transaction, t: string, contactId: string | null): Promise<C.ErasureRequest | null> {
  const row = await qFirst<Row>(tx, `SELECT ${COLS} FROM erasure_requests WHERE tenant_id=$1 AND ${OPEN} AND contact_id IS NOT DISTINCT FROM $2`,
    [t, contactId]);
  return row ? view(row) : null;
}
/** DR-14: the last request for the business, when its week ended with something still open. */
export async function stoppedErasure(tx: Transaction, t: string, now: Date): Promise<C.BusinessErasureState["stopped"]> {
  const row = await qFirst<{ status: string; finished_at: Date; stop_reason: C.ErasureCloseFirst[] }>(tx, `SELECT status, finished_at, stop_reason
    FROM erasure_requests WHERE tenant_id=$1 AND scope='business' ORDER BY requested_at DESC, id DESC LIMIT 1`, [t]);
  return row?.status === "stopped" && now.getTime() - row.finished_at.getTime() < C.ERASURE_STOPPED_DAYS * 24 * HOUR_MS
    ? { at: iso(row.finished_at), reasons: row.stop_reason } : null;
}
/** DR-9: this customer's bookings to come. Nobody can tell the customer about one after the deletion. */
export const upcomingBookings = (tx: Transaction, t: string, contactId: string, now: Date) => countRows(tx,
  `SELECT count(*) AS n FROM bookings b WHERE b.tenant_id=$1 AND b.status='confirmed' AND b.ends_at>$3 AND (
     EXISTS (SELECT 1 FROM booking_contacts l WHERE l.tenant_id=b.tenant_id AND l.booking_id=b.id AND l.contact_id=$2)
     OR EXISTS (SELECT 1 FROM intake_items i WHERE i.tenant_id=b.tenant_id AND i.id=b.intake_item_id AND i.contact_id=$2))`, [t, contactId, now]);

/** DR-14: a plan that will take money again, and every account at another company that is still connected. */
const CLOSE_FIRST: Readonly<Record<C.ErasureCloseFirst, string>> = {
  plan: `SELECT 1 FROM tenant_plans WHERE tenant_id=$1 AND status IN ('trialing','active','past_due') AND NOT cancel_at_period_end
    UNION ALL SELECT 1 FROM plan_subscriptions WHERE tenant_id=$1 AND ended_at IS NULL AND NOT cancel_at_period_end
      AND status NOT IN ('canceled','unpaid','paused','incomplete','incomplete_expired')`,
  connection: "SELECT 1 FROM connections WHERE tenant_id=$1 AND status<>'disconnected'",
  calendar: "SELECT 1 FROM calendar_connections WHERE tenant_id=$1 AND status<>'disconnected'",
  mailbox: "SELECT 1 FROM outreach_mailboxes WHERE tenant_id=$1 AND status<>'disconnected'",
};
export async function closeFirst(tx: Transaction, t: string): Promise<C.ErasureCloseFirst[]> {
  const live = new Set<C.ErasureCloseFirst>();
  for (const kind of C.ERASURE_CLOSE_FIRST) if (await qHit(tx, `${CLOSE_FIRST[kind]} LIMIT 1`, [t])) live.add(kind);
  return [...live];
}

const target = (type: string, visible: (tx: Transaction, t: C.Target) => Promise<boolean>): ActionHandler["resolveTarget"] => async (tx, t) => {
  if (t.type !== type) throw new C.ValidationFailed(`This action requires a ${type} target`);
  // Another tenant's row is not visible, so it reads like one that never was.
  if (!(await visible(tx, t))) throw new C.NotFound();
  return { tenantId: t.tenantId, type, id: t.id };
};
const has = (table: string) => (tx: Transaction, t: C.Target) => qHit(tx, `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2${notErased(table)}`, [t.tenantId, t.id]);

/** DR-13: a name as somebody reads and types it: single spaces, any case, and the curly marks that a phone puts in by itself. */
const typed = (name: string) => name.normalize("NFC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();

type Ctx = Parameters<ActionHandler["handle"]>[0];
/** DR-6 again here, so no other principal or permissive dispatch gets in. The clock is read after the last wait. */
async function ownerAt({ tx, binding: { tenantId, actorId }, clock }: Ctx): Promise<Date> {
  await requireMember(tx, tenantId, actorId, "erase");
  await lockKey(tx, `erasure:${tenantId}`);
  return clock();
}
async function ask(ctx: Ctx, now: Date, contactId: string | null, waitHours: number) {
  const { tx, binding: { tenantId: t, actorId } } = ctx, open = await openErasure(tx, t, contactId);
  if (open) return { result: { changed: false, request: open } };
  const row = (await qFirst<Row>(tx, `INSERT INTO erasure_requests (tenant_id,id,scope,contact_id,requested_by,requested_at,due_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COLS}`, [t, ctx.generateId(), contactId === null ? "business" : "customer", contactId, actorId,
    clockInstant(now), clockInstant(new Date(now.getTime() + waitHours * HOUR_MS))]))!;
  return { result: { changed: true, request: view(row) } };
}

export const erasureHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [C.CUSTOMER_ERASURE_REQUEST_ACTION]: actionHandler(target("contact", has("crm_contacts")), C.requestCustomerErasureCommandSchema,
    async (ctx) => ask(ctx, await ownerAt(ctx), ctx.binding.target.id, C.CUSTOMER_ERASURE_WAIT_HOURS)),
  [C.BUSINESS_ERASURE_REQUEST_ACTION]: actionHandler(target("tenant", async (tx, t) => t.id === t.tenantId && tenantVisible(tx, t.tenantId)),
    C.requestBusinessErasureCommandSchema, async (ctx) => {
      const now = await ownerAt(ctx), { tx, binding: { tenantId: t } } = ctx;
      const { name } = (await qFirst<{ name: string }>(tx, "SELECT name FROM tenants WHERE tenant_id=$1", [t]))!;
      if (typed(ctx.payload.businessName) !== typed(name))
        throw new C.Conflict("The name does not match", { reason: "name_mismatch" });
      const live = await closeFirst(tx, t);
      if (live.length > 0) throw new C.Conflict("Close these first", { reason: "close_first", closeFirst: live });
      return ask(ctx, now, null, C.BUSINESS_ERASURE_WAIT_HOURS);
    }),
  [C.ERASURE_CANCEL_ACTION]: actionHandler(target(C.ERASURE_TARGET, has("erasure_requests")), C.cancelErasureCommandSchema, async (ctx) => {
    const now = await ownerAt(ctx), { tx, binding: { tenantId: t, actorId, target: { id } } } = ctx;
    // The row decides between this and a worker that is claiming it: only one of the two updates finds it waiting.
    const row = await qFirst<Row>(tx, `UPDATE erasure_requests SET status='cancelled', cancelled_by=$3, cancelled_at=$4
      WHERE tenant_id=$1 AND id=$2 AND status='waiting' RETURNING ${COLS}`, [t, id, actorId, clockInstant(now)]);
    if (!row) throw new C.Conflict("The deletion has started or is closed", { reason: "erasure_closed" });
    return { result: { changed: true, request: view(row) } };
  }),
  [C.CUSTOMER_ERASURE_FINISH_ACTION]: actionHandler(target("contact", (tx, t) =>
    qHit(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 AND erased_at IS NOT NULL", [t.tenantId, t.id])), C.finishCustomerErasureCommandSchema,
  async ({ tx, binding: { tenantId: t, actorId, target: { id } }, payload: { requestId } }) => {
    if (actorId !== erasureActorId(t)) throw new C.TenantDenied();
    const done = await qFirst<{ counts: ErasureCounts }>(tx, `SELECT counts FROM erasure_requests
      WHERE tenant_id=$1 AND id=$2 AND contact_id=$3 AND status='erasing' AND last_pass_at IS NOT NULL`, [t, requestId, id]);
    if (!done) throw new C.Conflict("The deletion is not done");
    return { result: { outcome: "completed", counts: done.counts } };
  }),
  [C.BUSINESS_ERASURE_FINISH_ACTION]: actionHandler(target("tenant", async (tx, t) => t.id === t.tenantId && tenantVisible(tx, t.tenantId)), C.finishBusinessErasureCommandSchema,
    async ({ tx, binding: { tenantId: t, actorId }, payload: { requestId } }) => {
      if (actorId !== erasureActorId(t)) throw new C.TenantDenied();
      const done = await qFirst<{ counts: ErasureCounts }>(tx, `SELECT counts FROM erasure_requests
        WHERE tenant_id=$1 AND id=$2 AND scope='business' AND status='erasing' AND last_pass_at IS NOT NULL`, [t, requestId]);
      if (!done) throw new C.Conflict("The deletion is not done");
      return { result: { outcome: "completed", counts: done.counts } };
    }),
});
