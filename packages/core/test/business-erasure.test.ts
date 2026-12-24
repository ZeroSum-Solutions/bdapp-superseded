// data-retention.md DR-14 to DR-16: the worker that deletes a whole business.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUSINESS_ERASURE_FINISH_ACTION, CUSTOMER_ERASURE_FINISH_ACTION, erasureFinishedSchema, siteObjectKeys } from "@zs/contracts";
import {
  createErasureSession, createErasureWorker, createFakeProvider, createMemorySiteStore, directDispatch, erasureActorId, type ErasureReport,
} from "../src/index.js";
import { DAY, HOUR, expectErr, mkCmd, openTwoTenant, seedBookable, uid } from "./edge-helpers.js";
import { makeDeliveryWorker } from "./kit.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), WEEK = 7 * DAY, GAP = 15 * 60_000, NAME = "Quillon Works", TEXT = /quill/i;
const NONE = { firstPasses: 0, finished: 0, stopped: 0, errors: 0, budgetSpent: false };
/** DR-16. */
const STAYS = ["actions", "crm_contacts", "erasure_requests", "message_deliveries", "outbox", "tenant_plans", "tenants", "voice_calls", "voice_textback_consents", "voice_textback_disclosures",
  "wallet_ledger", "wallet_reservations", "wallets"];
type Env = Awaited<ReturnType<typeof openTwoTenant>>;
let env: Env, tables: string[], reports: ErasureReport[], store: ReturnType<typeof createMemorySiteStore>, claims: Map<string, string>;
beforeAll(async () => {
  env = await openTwoTenant(START);
  tables = (await env.database.pool.query<{ t: string }>(`SELECT c.relname AS t FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='tenant_id'
    WHERE c.relkind='r' AND c.relnamespace='public'::regnamespace ORDER BY 1`)).rows.map((r) => r.t);
});
afterAll(async () => { await env?.close(); });
beforeEach(async () => {
  reports = []; store = createMemorySiteStore(); claims = new Map(); env.clk.now = START;
  await env.exec("UPDATE erasure_requests SET status='stopped', stop_reason='{business}', trace=NULL, finished_at=$1 WHERE status IN ('waiting','erasing') AND first_pass_at IS NULL", [at(0)]);
});

const at = (ms: number) => new Date(START + ms);
const put = async (table: string, row: Record<string, unknown>) => {
  const keys = Object.keys(row);
  await env.database.pool.query(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, Object.values(row));
};
/** Every row of one business, as the admin: no role may read every column. */
const rowsOf = async (t: string) => {
  const all: Record<string, string[]> = {};
  for (const name of tables) {
    const { rows } = await env.database.pool.query<{ r: string }>(`SELECT row_to_json(x)::text AS r FROM ${name} x WHERE tenant_id=$1 ORDER BY 1`, [t]);
    if (rows.length) all[name] = rows.map((r) => r.r);
  }
  return all;
};
/** `stop` ends one of the worker's own transactions, by its number, before it commits; `after` once it has. */
const worker = (o: { stop?: number; after?: number; files?: object; users?: object; budgetMs?: number; tick?: number } = {}) => {
  let n = 0;
  return createErasureWorker({
    service: async (work) => {
      const i = n += 1, boom = (here: number | undefined) => { if (here === i) throw new Error(`${NAME} broke it`); };
      env.clk.add(o.tick ?? 0);
      const out = await env.service(async (tx) => { const done = await work(tx); boom(o.stop); return done; });
      boom(o.after); return out;
    },
    db: env.database.db, clock: env.clk.clock, generateId: uid, budgetMs: o.budgetMs ?? 15_000, report: (e) => { reports = [...reports, e]; },
    business: { files: { ...store, ...o.files }, users: { tenantOf: async (id) => claims.get(id) ?? null, remove: async (id) => { claims.delete(id); }, ...o.users } },
  });
};
const row = (id: string) => env.one("SELECT * FROM erasure_requests WHERE id=$1", [id]);

/** A business with a team, a public site, files, a customer, a message on its way, a paid text-back and an owner who asked for its deletion. */
async function business() {
  const t = uid(), now = at(0), host = `quillon-${t.slice(0, 8)}.example.test`;
  await env.exec("INSERT INTO tenants (tenant_id,name,provisioning_owner_email) VALUES ($1,$2,'quill@example.test')", [t, NAME]);
  const owner = (await env.addMember(t, "owner")).userId, staff = (await env.addMember(t, "staff")).userId; claims.set(owner, t); claims.set(staff, t);
  await put("wallets", { tenant_id: t, balance: 900, reserved: 30, updated_at: now });
  await put("tenant_plans", { tenant_id: t, plan: "studio", plan_interval: "month", status: "canceled", read_only_after: now, created_at: now, updated_at: now });
  const me = env.session(owner, t), erase = createErasureSession(env.deps(), { tenantId: t, actorId: owner });
  await env.exec("UPDATE tenant_plans SET status='active', read_only_after=NULL, cancel_at_period_end=true WHERE tenant_id=$1", [t]);
  const contact = (await me.upsertContact({ displayName: "Quill", email: `quill@example.test`, phone: "+15550140001" }, uid())).result.contact.id as string;
  const other = (await me.upsertContact({ displayName: "Quilla", email: `quilla@example.test` }, uid())).result.contact.id as string;
  const { resourceId } = await seedBookable(env.service, t, START), site = uid();
  const reply = (await me.draftReply({ contactId: contact, subject: "Hi Quill", body: "Dear Quill" }, uid())).result.id as string;
  await me.approveReply(reply, {}, uid());
  await put("sites", { tenant_id: t, id: site, name: NAME, created_at: now, updated_at: now });
  await put("site_hosts", { tenant_id: t, host, site_id: site, created_at: now });
  const file = (key: string) => store.put(key, new TextEncoder().encode(NAME), { contentType: "text/plain" });
  for (let i = 0; i < 3; i += 1) await file(siteObjectKeys.blob(t, String(i).repeat(64)));
  await file(`t/${t}/intake/${uid()}/x.pdf`);
  await file(siteObjectKeys.host(host));
  const { assignment } = await env.one<{ assignment: string }>("SELECT assignment FROM site_hosts WHERE host=$1", [host]);
  await store.put(siteObjectKeys.host(host), new TextEncoder().encode(JSON.stringify({ format: 1, host, assignment: Number(assignment), tenantId: t, siteId: site, releaseId: uid(), version: 1 })), { contentType: "application/json" });
  const call = `CA${uid().replace(/-/g, "")}`;
  await put("voice_textback_disclosures", { tenant_id: t, version: "v1", text: "May we text you?", created_at: now });
  await put("voice_textback_disclosures", { tenant_id: t, version: "v2", text: "Quillon may text you?", created_at: now });
  await put("voice_calls", { tenant_id: t, call_sid: call, from_e164: "+15550140001", to_e164: "+15550199999", disclosure_version: "v1", incoming_twiml: "<Response><Say>Quillon Works</Say></Response>", created_at: now });
  await put("voice_textback_consents", { tenant_id: t, call_sid: call, contact_id: contact, caller_e164: "+15550140001", disclosure_version: "v1", disclosure_text: "May we text you?", created_at: now });
  await put("wallet_reservations", { tenant_id: t, id: uid(), amount: 10, status: "held", created_at: now, job_kind: "image_job", job_id: uid() });
  const customers = (await erase.requestCustomer(other, uid())).result.request.id;
  const request = (await erase.requestBusiness({ businessName: NAME }, uid())).result.request.id;
  return { t, owner, staff, me, erase, contact, other, resourceId, host, reply, customers, request };
}
type Business = Awaited<ReturnType<typeof business>>;
const receipts = (t: string) => env.rows("SELECT actor_id, payload, result FROM actions WHERE tenant_id=$1 AND action_type=$2", [t, BUSINESS_ERASURE_FINISH_ACTION]);
/** DR-16 as somebody would check it from outside. */
async function expectGone(p: Business) {
  const left = await rowsOf(p.t);
  expect(Object.keys(left).filter((name) => !STAYS.includes(name))).toEqual([]);
  expect(JSON.stringify(left)).not.toMatch(TEXT);
  expect(store.keys().filter((key) => !key.startsWith(`t/${env.b}/`) && !key.startsWith("hosts/"))).toEqual([]);
  expect(JSON.parse(new TextDecoder().decode((await store.get(siteObjectKeys.host(p.host)))!.body))).toMatchObject({ retired: true });
  expect([claims.has(p.owner), claims.has(p.staff)]).toEqual([false, false]);
  expect(await row(p.request)).toMatchObject({ status: "finished", trace: null, stop_reason: null, next_attempt_at: null });
  const [receipt, ...more] = await receipts(p.t);
  expect(more).toEqual([]);
  return erasureFinishedSchema.parse({ actionId: uid(), result: receipt!["result"] }).result;
}

describe("a business whose week is over (DR-15, DR-16)", () => {
  it("loses its way in, its site, its files and its rows, and then its users; what stays has no text", async () => {
    const p = await business(), hold = await env.one<{ id: string }>("SELECT id FROM wallet_reservations WHERE tenant_id=$1", [p.t]), neighbour = env.b;
    const nOwner = (await env.addMember(neighbour, "owner")).userId;
    await env.session(nOwner, neighbour).upsertContact({ displayName: "Quill", email: "quill@example.test" }, uid());
    await store.put(siteObjectKeys.blob(neighbour, "a".repeat(64)), new Uint8Array([1]), { contentType: "text/plain" });
    claims.set(nOwner, neighbour);
    // This member is in the neighbour's team as well, and that one moved there: their users stay.
    const both = await env.addMember(p.t, "staff"), moved = await env.addMember(p.t, "staff");
    await put("tenant_members", { tenant_id: neighbour, id: uid(), email: "both@example.test", user_id: both.userId, role: "staff", created_at: at(0), updated_at: at(0) });
    claims.set(both.userId, p.t); claims.set(moved.userId, neighbour);
    // Nobody can tell whose the user of this one is, so it stays. This one left the team before the request: only a receipt still names them.
    const unnamed = (await env.addMember(p.t, "staff")).userId, former = await env.addMember(p.t, "staff"); claims.set(former.userId, p.t);
    await env.session(former.userId, p.t).upsertContact({ displayName: "Quilline", email: "quilline@example.test" }, uid());
    await p.me.removeMember(former.memberId, uid());
    let removed: string[] = [];
    const users = { remove: async (id: string) => { removed = [...removed, id]; claims.delete(id); } };
    const before = await rowsOf(neighbour);

    const live = (await store.get(siteObjectKeys.host(p.host)))!.body;
    env.clk.now = START + WEEK - 1;
    expect(await worker().run()).toMatchObject({ finished: 0, stopped: 0 }); // The customer's own deletion was due long ago, and has had its first pass.
    expect((await row(p.request))["status"]).toBe("waiting");
    env.clk.now = START + WEEK;
    expect(await worker().run()).toEqual({ ...NONE, firstPasses: 1 });
    expect(await row(p.request)).toMatchObject({ status: "erasing", first_pass_at: at(WEEK), last_pass_at: null, next_attempt_at: at(WEEK + GAP) });
    // Nobody is a member any more, and nothing of a customer's deletion is left open, its addresses included.
    for (const actor of [p.owner, p.staff]) await expectErr(env.session(actor, p.t).listContacts({ limit: 1 }), "TenantDenied");
    expect(await row(p.customers)).toMatchObject({ status: "stopped", stop_reason: ["business"], trace: null });
    expect(await env.one("SELECT status FROM wallet_reservations WHERE id=$1", [hold.id])).toEqual({ status: "released" });
    expect(claims.size).toBe(6);

    // Something that was being saved during the first pass has committed since, and a publish that was under way has put the site back.
    await store.put(siteObjectKeys.host(p.host), live, { contentType: "application/json" });
    await put("crm_contacts", { tenant_id: p.t, id: uid(), display_name: "Quill, late", normalized_email: "late.quill@example.test", created_at: at(WEEK), updated_at: at(WEEK) });
    await store.put(siteObjectKeys.blob(p.t, "f".repeat(64)), new TextEncoder().encode(NAME), { contentType: "text/plain" });
    env.clk.add(GAP - 1); expect(await worker().run()).toEqual(NONE);
    env.clk.add(1); expect(await worker({ users }).run()).toEqual({ ...NONE, finished: 1 });
    const { counts } = await expectGone(p);
    expect(counts).toMatchObject({ tenant_members: 5, site_hosts: 1, inbox_replies: 1, files: 5, users: 3 });
    expect([[...removed].sort(), removed.includes(unnamed)]).toEqual([[p.owner, p.staff, former.userId].sort(), false]);
    expect(counts["crm_contacts"]).toBeGreaterThanOrEqual(2);
    expect([claims.get(both.userId), claims.get(moved.userId), claims.get(nOwner)]).toEqual([p.t, neighbour, neighbour]);
    expect([await rowsOf(neighbour), store.keys().includes(siteObjectKeys.blob(neighbour, "a".repeat(64)))]).toEqual([before, true]);
    expect(await env.one("SELECT name, provisioning_owner_email FROM tenants WHERE tenant_id=$1", [p.t])).toEqual({ name: "Deleted business", provisioning_owner_email: null });
    env.clk.add(30 * DAY);
    expect([await worker().run(), reports]).toEqual([NONE, []]);
  });
});

describe("what can go wrong", () => {
  /** Runs until the request is closed, however long the worker waits in between. */
  const toTheEnd = async (p: Business) => { for (let i = 0; i < 12 && (await row(p.request))["status"] !== "finished"; i += 1) { env.clk.add(2 * HOUR); await worker().run(); } };

  it("deletes nothing when something is open again by then, and says what (DR-14)", async () => {
    const p = await business();
    await env.exec("UPDATE tenant_plans SET cancel_at_period_end=false WHERE tenant_id=$1", [p.t]);
    await env.exec("INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,last_checked_at,created_at,updated_at)"
      + " SELECT tenant_id,$2,'native','shopify','1','quillon.myshopify.com','Shop','active',id,$3,$3,$3 FROM tenant_members WHERE user_id=$1", [p.owner, uid(), at(0)]);
    await p.erase.cancel(p.customers, uid());
    const before = await rowsOf(p.t), files = store.keys();
    env.clk.now = START + WEEK;
    expect(await worker().run()).toEqual({ ...NONE, stopped: 1 });
    expect(await row(p.request)).toMatchObject({ status: "stopped", stop_reason: ["plan", "connection"], finished_at: at(WEEK), trace: null, first_pass_at: null });
    const { erasure_requests: _requests, ...left } = await rowsOf(p.t), { erasure_requests: _before, ...same } = before;
    expect([left, store.keys(), await receipts(p.t)]).toEqual([same, files, []]);
    // Owners are told for 30 days, or until somebody asks again.
    const state = () => p.erase.businessState(), closeFirst = ["plan", "connection"], stopped = { at: at(WEEK).toISOString(), reasons: closeFirst };
    expect(await state()).toEqual({ request: null, closeFirst, stopped });
    expect(await createErasureSession(env.deps(), { tenantId: p.t, actorId: p.staff }).businessState()).toEqual({ request: null, closeFirst: null, stopped: null });
    env.clk.add(30 * DAY - 1); expect((await state()).stopped).toEqual(stopped);
    env.clk.add(1); expect((await state()).stopped).toBeNull();
    env.clk.now = START + WEEK;
    await env.exec("UPDATE tenant_plans SET cancel_at_period_end=true WHERE tenant_id=$1", [p.t]);
    await env.exec("UPDATE connections SET status='disconnected', account_label=NULL WHERE tenant_id=$1", [p.t]);
    env.clk.add(HOUR);
    const { request } = (await p.erase.requestBusiness({ businessName: NAME }, uid())).result;
    expect(await state()).toEqual({ request, closeFirst: [], stopped: null });
    await p.erase.cancel(request.id, uid()); expect(await state()).toEqual({ request: null, closeFirst: [], stopped: null });
  });

  it("ends the same way after a crash at any step, before or after its commit, with one receipt", async () => {
    for (const kind of ["stop", "after"] as const) for (let n = 1, broke = true; broke; n += 1) {
      const p = await business(); await p.erase.cancel(p.customers, uid());
      reports = []; env.clk.now = START + WEEK;
      await worker({ [kind]: n }).run().catch(() => undefined);
      env.clk.add(HOUR); await worker({ [kind]: n }).run().catch(() => undefined);
      broke = reports.length > 0 || (n < 3);
      await toTheEnd(p);
      await expectGone(p);
      expect(JSON.stringify(reports), `${kind} ${n}`).not.toMatch(TEXT);
      if (n > 20) throw new Error("the worker never ran without a crash");
      env.clk.now = START;
    }
  }, 60_000);

  it("goes on in the next run when its time is over, and when the store or the sign-in service does not answer", async () => {
    const p = await business(); await p.erase.cancel(p.customers, uid()); env.clk.now = START + WEEK;
    const down = async () => { throw new Error(`no answer about ${NAME}`); };
    expect(await worker({ files: { get: down } }).run()).toEqual({ ...NONE, errors: 1 });
    // What the check found stays true meanwhile: nobody can get in and add to it.
    await expectErr(p.me.listContacts({ limit: 1 }), "TenantDenied");
    env.clk.add(HOUR); expect(await worker({ budgetMs: 1_000, tick: 400 }).run()).toEqual({ ...NONE, budgetSpent: true });
    // It goes on at once, not after the wait that follows a failure.
    expect((await row(p.request))["next_attempt_at"]).toEqual(new Date(env.clk.now));
    expect(await worker({ files: { list: down } }).run()).toEqual({ ...NONE, errors: 1 });
    env.clk.add(HOUR); expect(await worker({ files: { list: async () => [siteObjectKeys.blob(env.b, "a".repeat(64))] } }).run()).toEqual({ ...NONE, errors: 1 });
    env.clk.add(2 * HOUR); expect(await worker().run()).toEqual({ ...NONE, firstPasses: 1 });
    env.clk.add(2 * HOUR); expect(await worker({ users: { tenantOf: down } }).run()).toEqual({ ...NONE, errors: 1 });
    expect([await receipts(p.t), (await row(p.request))["trace"]]).toMatchObject([[], { users: expect.arrayContaining([p.owner, p.staff]) }]);
    env.clk.add(2 * HOUR); expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    expect(reports.map((r) => r.step)).toEqual(["files", "files", "files", "users"]);
    expect((await expectGone(p)).counts).toMatchObject({ files: 4, users: 2 });
  });

  it("lets the delivery worker end a message that was on its way, unsent, and gives its money back", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), deliveries = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
    for (let i = 0; i < 12; i += 1) await deliveries.runOnce(); // What the tests above left.
    const p = await business(); await p.erase.cancel(p.customers, uid());
    provider.queue("timeout"); await deliveries.runOnce();
    const held = () => env.rows("SELECT d.status, r.status AS money FROM message_deliveries d JOIN wallet_reservations r ON r.tenant_id=d.tenant_id AND r.delivery_id=d.id WHERE d.tenant_id=$1", [p.t]);
    expect(await held()).toEqual([{ status: "uncertain", money: "held" }]);
    await env.exec("UPDATE message_deliveries SET status='pending', outcome_unknown=false, next_attempt_at=$2 WHERE tenant_id=$1", [p.t, at(WEEK)]);
    env.clk.now = START + WEEK; await worker().run(); await toTheEnd(p);
    const calls = provider.calls.length;
    expect(await held()).toEqual([{ status: "pending", money: "held" }]);
    for (let i = 0; i < 3; i += 1) { env.clk.add(HOUR); await deliveries.runOnce(); }
    expect([provider.calls.length, await held(), await env.one("SELECT balance::int, reserved::int FROM wallets WHERE tenant_id=$1", [p.t])]).toEqual([calls, [{ status: "blocked", money: "released" }], { balance: 900, reserved: 20 }]);
    await expectGone(p);
  });

  it("sends nothing from the moment it starts, whatever is gone already, and leaves the customers' own requests alone", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), deliveries = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
    for (let i = 0; i < 12; i += 1) await deliveries.runOnce(); // What the tests above left.
    const p = await business(), calls = provider.calls.length;
    // A large business is deleted in many steps, and other workers run between two of them. This one has lost no address, approval or stop yet.
    await env.exec("UPDATE erasure_requests SET status='erasing', next_attempt_at=$2 WHERE id=$1", [p.request, at(30 * DAY)]);
    env.clk.now = START + WEEK;
    for (let i = 0; i < 3; i += 1) await deliveries.runOnce();
    expect([provider.calls.length, await env.rows("SELECT status, final_reason FROM message_deliveries WHERE tenant_id=$1", [p.t])]).toEqual([calls, [{ status: "blocked", final_reason: "no_address" }]]);
    expect(await worker().run()).toEqual(NONE);
    expect((await row(p.customers))["status"]).toBe("waiting");
    await env.exec("UPDATE erasure_requests SET next_attempt_at=$2 WHERE id=$1", [p.request, at(WEEK)]);
    await toTheEnd(p);
    await expectGone(p);
  });

  it("lets a business that takes many runs go behind another whose turn has come", async () => {
    const [big, small] = [await business(), await business()]; for (const p of [big, small]) await p.erase.cancel(p.customers, uid());
    env.clk.now = START + WEEK;
    await env.exec("UPDATE erasure_requests SET next_attempt_at=$2 WHERE id=$1", [big.request, at(WEEK)]);
    await env.exec("UPDATE erasure_requests SET next_attempt_at=$2 WHERE id=$1", [small.request, at(WEEK - HOUR)]);
    await worker({ stop: 2 }).run();
    expect([(await row(small.request))["first_pass_at"], (await row(big.request))["first_pass_at"]]).toEqual([null, at(WEEK)]);
    await toTheEnd(small); await toTheEnd(big);
  });
});

describe("the receipt of a business (DR-15)", () => {
  it("is the worker's alone, and only for a deletion whose last pass is done", async () => {
    const p = await business(), finish = (actor: string, t: string = p.t) =>
      directDispatch(env.deps(), t, actor, async () => undefined)(mkCmd(t, BUSINESS_ERASURE_FINISH_ACTION, "tenant", t, { requestId: p.request }));
    env.clk.now = START + WEEK;
    await expectErr(finish(erasureActorId(p.t)), "Conflict");
    await worker().run();
    await expectErr(finish(erasureActorId(p.t)), "Conflict");
    for (const actor of [p.owner, erasureActorId(env.b)]) await expectErr(finish(actor), "TenantDenied");
    await expectErr(finish(erasureActorId(env.b), env.b), "Conflict");
    expect([await receipts(p.t), await env.cnt("actions", "action_type=$1 AND tenant_id=$2", [CUSTOMER_ERASURE_FINISH_ACTION, p.t])]).toEqual([[], 0]);
  });
});
