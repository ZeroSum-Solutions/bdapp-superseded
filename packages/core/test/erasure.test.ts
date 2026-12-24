// data-retention.md DR-1, DR-3, DR-5, DR-6, DR-13, DR-14: asking for a deletion, taking it back, and who can.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BUSINESS_ERASURE_REQUEST_ACTION, CUSTOMER_ERASURE_REQUEST_ACTION, ERASURE_CANCEL_ACTION, ERASURE_TARGET, businessErasureStateSchema,
  customerErasureStateSchema, erasureOutputSchema, type JsonValue,
} from "@zs/contracts";
import {
  ACTION_PERMISSIONS, agentActorId, approvalPolicy, approvedDispatch, createErasureSession, directDispatch,
} from "../src/index.js";
import { keepReceipt } from "../src/actions/receipt.js";
import { cannotBeApproved } from "../src/approvals/index.js";
import { DAY, HOUR, expectErr, holdLock, mkCmd, openTwoTenant, uid, waitForLock } from "./edge-helpers.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), at = (ms: number) => new Date(START + ms), iso = (ms: number) => at(ms).toISOString();
const ALL = [CUSTOMER_ERASURE_REQUEST_ACTION, BUSINESS_ERASURE_REQUEST_ACTION, ERASURE_CANCEL_ACTION];
let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>;
beforeAll(async () => { env = await openTwoTenant(START); m = await env.members(); });
afterAll(async () => { await env?.close(); });

const es = (actorId: string, tenantId: string) => createErasureSession(env.deps(), { tenantId, actorId });
const settle = <T>(p: Promise<T>) => p.then((v): unknown => v, (e: unknown) => e);
/** A business of its own, two owners, one staff member and one customer. */
async function fresh(name = "Halden Rowe") {
  const tenantId = uid();
  await env.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [tenantId, name]);
  const [owner, second, staff] = [await env.addMember(tenantId, "owner"), await env.addMember(tenantId, "owner"), await env.addMember(tenantId, "staff")];
  const customer = async () => (await env.session(owner.userId, tenantId).upsertContact(
    { displayName: "Mira", email: `mira-${uid().slice(0, 8)}@example.test` }, uid())).result.contact.id;
  return { t: tenantId, owner: owner.userId, second: second.userId, staff: staff.userId, memberId: owner.memberId, customer, contact: await customer(),
    s: es(owner.userId, tenantId), s2: es(second.userId, tenantId) };
}
const requests = (t: string) => env.rows("SELECT id, scope, status FROM erasure_requests WHERE tenant_id=$1 ORDER BY requested_at, id", [t]);

describe("one customer (DR-5)", () => {
  it("waits 24 hours, keeps one open request, and any owner can take it back", async () => {
    const { t, s, s2, second, contact } = await fresh(), key = uid();
    expect(customerErasureStateSchema.parse(await s.customerState(contact))).toEqual({ request: null, upcomingBookings: 0 });
    const first = erasureOutputSchema.parse(await s.requestCustomer(contact, key)), { request } = first.result;
    expect(first.result).toEqual({ changed: true, request: { id: request.id, scope: "customer", contactId: contact, status: "waiting", requestedAt: iso(0), dueAt: iso(DAY) } });
    expect(await s.requestCustomer(contact, key)).toEqual(first);
    // Another owner who asks as well gets the request that is there, and no second one.
    expect((await s2.requestCustomer(contact, uid())).result).toEqual({ changed: false, request });
    expect((await s2.customerState(contact)).request).toEqual(request);
    expect((await s2.cancel(request.id, uid())).result).toEqual({ changed: true, request: { ...request, status: "cancelled" } });
    expect(await env.one("SELECT cancelled_by, cancelled_at FROM erasure_requests WHERE tenant_id=$1 AND id=$2", [t, request.id]))
      .toEqual({ cancelled_by: second, cancelled_at: at(0) });
    await expectErr(s.cancel(request.id, uid()), "Conflict", "erasure_closed");
    expect((await s.customerState(contact)).request).toBeNull();
    // Taken back, so it can be asked for again. The customer is untouched.
    expect((await s.requestCustomer(contact, uid())).result.changed).toBe(true);
    expect(await env.one("SELECT display_name FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, contact])).toEqual({ display_name: "Mira" });
  });

  it("leaves receipts with IDs and times only", async () => {
    const { t, s, contact } = await fresh(), { actionId, result } = await s.requestCustomer(contact, uid());
    const row = await env.one("SELECT payload, result, target FROM actions WHERE tenant_id=$1 AND id=$2", [t, actionId]);
    expect(row).toEqual({ payload: {}, result, target: { tenantId: t, type: "contact", id: contact } });
    expect(await env.rows("SELECT event_type, payload FROM outbox WHERE tenant_id=$1 AND action_id=$2", [t, actionId]))
      .toEqual([{ event_type: CUSTOMER_ERASURE_REQUEST_ACTION, payload: { actionId, actionType: CUSTOMER_ERASURE_REQUEST_ACTION, target: row.target, result } }]);
  });

  it("makes two owners who ask at once share one request", async () => {
    const { t, s, s2, contact } = await fresh(), lock = await holdLock(env.service, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`erasure:${t}`]);
    const both = Promise.all([s.requestCustomer(contact, uid()), s2.requestCustomer(contact, uid())]);
    try { await waitForLock(env.database.pool, lock.pid, 2); } finally { lock.release(); await lock.done; }
    const got = await both;
    expect([got.map((g) => g.result.changed).sort(), new Set(got.map((g) => g.result.request.id)).size, (await requests(t)).length]).toEqual([[false, true], 1, 1]);
  });

  it("dates a request from the time after its wait", async () => {
    const { t, s, contact } = await fresh(), lock = await holdLock(env.service, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`erasure:${t}`]);
    try {
      const mine = settle(s.requestCustomer(contact, uid()));
      try { await waitForLock(env.database.pool, lock.pid); env.clk.now = START + HOUR; } finally { lock.release(); await lock.done; }
      expect(await mine).toMatchObject({ result: { request: { requestedAt: iso(HOUR), dueAt: iso(HOUR + DAY) } } });
    } finally { env.clk.now = START; }
  });

  it("lets the worker that claimed it first win over a cancel", async () => {
    const { t, s, contact } = await fresh(), { request } = (await s.requestCustomer(contact, uid())).result;
    const claim = await holdLock(env.service, "UPDATE erasure_requests SET status='erasing' WHERE tenant_id=$1 AND id=$2 AND status='waiting'", [t, request.id]);
    const cancel = settle(s.cancel(request.id, uid()));
    try { await waitForLock(env.database.pool, claim.pid); } finally { claim.release(); await claim.done; }
    expect(await cancel).toMatchObject({ code: "Conflict", details: { reason: "erasure_closed" } });
    expect((await s.customerState(contact)).request).toEqual({ ...request, status: "erasing" });
    expect((await s.requestCustomer(contact, uid())).result).toEqual({ changed: false, request: { ...request, status: "erasing" } });
  });

  it("counts the customer's bookings to come, from the calendar and from a request (DR-9)", async () => {
    const { t, s, owner, contact, customer } = await fresh(), other = await customer(), [resource, page] = [uid(), uid()];
    await env.exec("INSERT INTO booking_resources (tenant_id,id,name,time_zone,slot_length_minutes,slot_step_minutes,buffer_before_minutes,"
      + "buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,'Room','UTC',30,30,0,0,0,60)", [t, resource]);
    await env.exec("INSERT INTO booking_pages (tenant_id,id,title,created_at) VALUES ($1,$2,'Page',$3)", [t, page, at(0)]);
    const booking = async (hours: number, cols = "", vals = "", ...p: unknown[]) => {
      const id = uid();
      await env.exec(`INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,created_at${cols})`
        + ` VALUES ($1,$2,$3,$4,$5,$4,$5,$6${vals})`, [t, id, resource, at(hours * HOUR), at((hours + 1) * HOUR), at(-DAY), ...p]);
      return id;
    };
    const known = async (hours: number, who: string, cols = "", vals = "", ...p: unknown[]) => env.exec(
      "INSERT INTO booking_contacts (tenant_id,booking_id,contact_id,linked_by) VALUES ($1,$2,$3,$4)", [t, await booking(hours, cols, vals, ...p), who, owner]);
    await known(-5, contact); await known(-0.5, contact); await known(5, contact); await known(14, other);
    await known(11, contact, ",status,cancelled_at,cancelled_by", ",'cancelled',$7,$8", at(-HOUR), owner);
    const intake = uid();
    await env.exec("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,status,contact_id,created_at)"
      + " VALUES ($1,$2,$3,'Mira','m@example.test','new_contact',$4,$5)", [t, intake, page, contact, at(-DAY)]);
    await booking(8, ",source,intake_item_id", ",'website',$7", intake);
    // The one that is still going on counts, with the one linked by hand and the one from the website.
    expect((await s.customerState(contact)).upcomingBookings).toBe(3);
  });
});

describe("the whole business (DR-13, DR-14)", () => {
  it("asks for the name, waits seven days, and shows every member that it is planned", async () => {
    const { t, s, s2, staff, contact } = await fresh("Joe's  \"Halden\" Rowe");
    for (const businessName of ["Joe's", "Joes Halden Rowe", "Halden Rowe"]) await expectErr(s.requestBusiness({ businessName }, uid()), "Conflict", "name_mismatch");
    await expectErr(s.requestBusiness({}, uid()), "ValidationFailed");
    expect(await requests(t)).toEqual([]);
    expect(businessErasureStateSchema.parse(await s.businessState())).toEqual({ request: null, closeFirst: [], stopped: null });
    const { request } = (await s.requestBusiness({ businessName: "joe\u2019s \u201cHalden\u201d ROWE " }, uid())).result;
    expect(request).toEqual({ id: request.id, scope: "business", contactId: null, status: "waiting", requestedAt: iso(0), dueAt: iso(7 * DAY) });
    expect((await s2.requestBusiness({ businessName: "Joe's  \"Halden\" Rowe" }, uid())).result).toEqual({ changed: false, request });
    expect(await es(staff, t).businessState()).toEqual({ request, closeFirst: null, stopped: null });
    // One customer can still be deleted meanwhile; the two are separate requests.
    expect((await s.requestCustomer(contact, uid())).result.changed).toBe(true);
    expect((await s2.cancel(request.id, uid())).result.request.status).toBe("cancelled");
    expect(await s.businessState()).toEqual({ request: null, closeFirst: [], stopped: null });
  });

  it("names what has to be closed first, and takes the request once each is", async () => {
    const { t, s, owner, memberId } = await fresh(), ask = () => s.requestBusiness({ businessName: "Halden Rowe" }, uid()), room = uid();
    const sealed = ["zsg1", "a".repeat(43), "b".repeat(16), "c".repeat(22)].join(".");
    await env.exec("INSERT INTO booking_resources (tenant_id,id,name,time_zone,slot_length_minutes,slot_step_minutes,buffer_before_minutes,"
      + "buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,'Room','UTC',30,30,0,0,0,60)", [t, room]);
    const steps: [string, string, unknown[], string][] = [
      ["plan", "INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,created_at,updated_at) VALUES ($1,'studio','month','active',$2,$2)", [at(0)],
        "UPDATE tenant_plans SET cancel_at_period_end=true WHERE tenant_id=$1"],
      // Paid for elsewhere already, so the plan above no longer shows it. An unpaid one has ended: nothing takes money for it again.
      ["plan", "INSERT INTO plan_subscriptions (tenant_id,id,status,started_at,status_since,created_at,updated_at) VALUES ($1,$2,'past_due',$3,$3,$3,$3)",
        [`sub_${uid().replace(/-/g, "")}`, at(0)], "UPDATE plan_subscriptions SET status='unpaid' WHERE tenant_id=$1"],
      ["connection", "INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,last_checked_at,created_at,updated_at)"
        + " VALUES ($1,$2,'native','shopify',$3,$4,'Shop','active',$5,$6,$6,$6)", [uid(), "gid://shopify/Shop/7101", "zs-erasure.myshopify.com", memberId, at(0)],
        "UPDATE connections SET status='disconnected', account_label=NULL WHERE tenant_id=$1"],
      ["calendar", "INSERT INTO calendar_connections (tenant_id,id,resource_id,created_by,status,refresh_token_sealed,next_sync_at,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$6,$6,$6)",
        [uid(), room, owner, sealed, at(0)], "UPDATE calendar_connections SET status='disconnected', refresh_token_sealed=NULL WHERE tenant_id=$1"],
      ["mailbox", "INSERT INTO outreach_mailboxes (tenant_id,id,email,display_name,sealed_refresh_token,created_at,updated_at) VALUES ($1,$2,'sales@halden.example','Sales',$3,$4,$4)",
        [uid(), sealed, at(0)], "UPDATE outreach_mailboxes SET status='disconnected', sealed_refresh_token=NULL WHERE tenant_id=$1"],
    ];
    for (const [, sql, params] of steps) await env.exec(sql, [t, ...params]);
    for (let i = 0; i < steps.length; i += 1) {
      const closeFirst = [...new Set(steps.slice(i).map(([kind]) => kind))];
      expect((await s.businessState()).closeFirst).toEqual(closeFirst);
      expect(await settle(ask())).toMatchObject({ code: "Conflict", details: { reason: "close_first", closeFirst } });
      await env.exec(steps[i]![3], [t]);
    }
    expect((await ask()).result.changed).toBe(true);
  });
});

describe("who can (DR-6)", () => {
  it("refuses staff, an outsider and another tenant's owner, and never says that a row exists elsewhere", async () => {
    const { t, s, staff, contact, customer } = await fresh(), { request } = (await s.requestCustomer(await customer(), uid())).result;
    for (const actor of [staff, uid(), m.owner.userId]) {
      const x = es(actor, t);
      await Promise.all([x.requestCustomer(contact, uid()), x.requestBusiness({ businessName: "Halden Rowe" }, uid()), x.cancel(request.id, uid())]
        .map((p) => expectErr(p, "TenantDenied")));
    }
    for (const x of [uid(), m.owner.userId].map((actor) => es(actor, t)))
      await Promise.all([x.customerState(contact), x.businessState()].map((p) => expectErr(p, "TenantDenied")));
    // Staff read the customer's page, so they see that the deletion is planned.
    expect((await es(staff, t).customerState(contact)).request).toBeNull();
    // From another business: the same answer as for an ID that never was.
    const theirs = es(m.owner.userId, env.a);
    for (const id of [contact, uid()]) { await expectErr(theirs.requestCustomer(id, uid()), "NotFound"); await expectErr(theirs.customerState(id), "NotFound"); }
    for (const id of [request.id, uid()]) await expectErr(theirs.cancel(id, uid()), "NotFound");
    expect(await requests(t)).toMatchObject([{ id: request.id, status: "waiting" }]);
  });

  it.each(["made staff", "removed"])("refuses a replay once the owner is %s", async (how) => {
    const { t, owner, s, contact } = await fresh(), key = uid(); await s.requestCustomer(contact, key);
    await env.exec(how === "removed" ? "DELETE FROM tenant_members WHERE tenant_id=$1 AND user_id=$2"
      : "UPDATE tenant_members SET role='staff' WHERE tenant_id=$1 AND user_id=$2", [t, owner]);
    await expectErr(s.requestCustomer(contact, key), "TenantDenied");
  });

  it("cannot run through an approval, an agent, a worker or a token", async () => {
    const { t, owner, staff, s, contact, customer } = await fresh(), { request } = (await s.requestCustomer(await customer(), uid())).result;
    const before = await env.cnt("actions", "tenant_id=$1", [t]);
    const target = { [CUSTOMER_ERASURE_REQUEST_ACTION]: ["contact", contact, {}], [BUSINESS_ERASURE_REQUEST_ACTION]: ["tenant", t, { businessName: "Halden Rowe" }],
      [ERASURE_CANCEL_ACTION]: [ERASURE_TARGET, request.id, {}] } as Record<string, [string, string, Record<string, unknown>]>;
    for (const type of ALL) {
      const [kind, id, payload] = target[type]!;
      expect([ACTION_PERMISSIONS[type], cannotBeApproved(type), approvalPolicy(type, ACTION_PERMISSIONS)]).toEqual(["erase", true, null]);
      await expectErr(env.session(owner, t).requestApproval({ action: { actionType: type, target: { type: kind, id }, payload: payload as JsonValue }, summary: "Erase" }, uid()),
        "ValidationFailed");
      // A row written past that check still does not run, even for the owner who approved it.
      const approvalId = uid();
      await env.exec("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,"
        + "expires_at,status,decided_by,decided_at) VALUES ($1,$2,$3,$4,$5,$6,'Erase',$7,$8,$9,'approved',$7,$8)",
      [t, approvalId, type, kind, id, JSON.stringify(payload), owner, at(-1000), at(HOUR)]);
      await expectErr(approvedDispatch(env.deps(), t, owner)(approvalId), "TenantDenied");
      // An actor who is not an owner is refused even where the caller's own check lets the action through.
      for (const actor of [agentActorId(t), uid(), staff])
        await expectErr(directDispatch(env.deps(), t, actor, async () => undefined)(mkCmd(t, type, kind, id, payload)), "TenantDenied");
    }
    expect([await env.cnt("actions", "tenant_id=$1", [t]), (await requests(t)).length]).toEqual([before, 1]);
  });

  it("works on a read-only plan, for an owner who is leaving (PL-8)", async () => {
    const { t, owner, s, contact } = await fresh();
    await env.exec("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)"
      + " VALUES ($1,'studio','month','canceled',$2,$2,$2)", [t, at(-DAY)]);
    await expectErr(env.session(owner, t).upsertContact({ displayName: "New", email: "new@example.test" }, uid()), "Conflict", "plan_read_only");
    const { request } = (await s.requestCustomer(contact, uid())).result;
    await s.cancel(request.id, uid());
    expect((await s.requestBusiness({ businessName: "Halden Rowe" }, uid())).result.changed).toBe(true);
  });

  it("refuses another target type and any extra field", async () => {
    const { t, owner, contact } = await fresh(), run = directDispatch(env.deps(), t, owner, async () => undefined);
    await expectErr(run(mkCmd(t, CUSTOMER_ERASURE_REQUEST_ACTION, "deal", contact, {})), "ValidationFailed");
    await expectErr(run(mkCmd(t, CUSTOMER_ERASURE_REQUEST_ACTION, "contact", contact, { why: "Mira asked" })), "ValidationFailed");
    await expectErr(run(mkCmd(t, BUSINESS_ERASURE_REQUEST_ACTION, "tenant", env.a, { businessName: "Halden Rowe" })), "NotFound");
    expect(await requests(t)).toEqual([]);
  });
});

describe("receipts (DR-1, DR-3)", () => {
  it("answers a repeat of an action whose text is gone with a conflict, never with what is left", async () => {
    const { t, owner } = await fresh(), key = uid(), body = { displayName: "Mira", email: "mira@example.test" }, session = env.session(owner, t);
    const { actionId } = await session.upsertContact(body, key);
    expect((await session.upsertContact(body, key)).actionId).toBe(actionId);
    await env.exec("UPDATE actions SET text_erased_at=$3 WHERE tenant_id=$1 AND id=$2", [t, actionId, at(0)]);
    await expectErr(session.upsertContact(body, key), "IdempotencyConflict");
    expect(await env.cnt("actions", "tenant_id=$1 AND idempotency_key=$2", [t, key])).toBe(1);
  });

  it("keeps the words and IDs of a receipt whatever an eraser makes of the rest", () => {
    const was = { outcome: "queued", status: "sent", notice: "a", customerNotice: "b", changed: true, applied: false, id: "1", approvalId: "2",
      contact: { id: "3", name: "Mira" }, body: "sent" };
    const receipt = { ...was, contact: { id: "3" }, body: "[erased]" };
    expect(keepReceipt(was, { status: "[erased]", id: null, body: "[erased]" })).toEqual(receipt);
    expect(keepReceipt(was, { contact: { id: "x", name: "[erased]" } })).toEqual({ ...receipt, contact: { id: "3", name: "[erased]" }, body: undefined });
    // A word that was not there does not appear, and an answer that is no object has no receipt part.
    expect(keepReceipt({ body: "x" }, { body: "[erased]" })).toEqual({ body: "[erased]" });
    expect([keepReceipt("x", "[erased]"), keepReceipt(null, null)]).toEqual(["[erased]", null]);
  });
});
