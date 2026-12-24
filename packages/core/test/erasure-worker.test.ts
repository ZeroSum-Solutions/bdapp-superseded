// data-retention.md DR-11, DR-12, DR-19: the worker that deletes a customer when the waiting time is over.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CUSTOMER_ERASURE_FINISH_ACTION, erasureFinishedSchema } from "@zs/contracts";
import { createErasureSession, createErasureWorker, directDispatch, erasureActorId, type ErasureReport } from "../src/index.js";
import { DAY, HOUR, expectErr, holdWork, mkCmd, openTwoTenant, uid } from "./edge-helpers.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), MINUTE = 60_000, GAP = 15 * MINUTE;
type Env = Awaited<ReturnType<typeof openTwoTenant>>;
let env: Env, owners: Record<string, string>, reports: ErasureReport[];
beforeAll(async () => {
  env = await openTwoTenant(START); owners = {};
  for (const t of [env.a, env.b]) owners[t] = (await env.addMember(t, "owner")).userId;
});
afterAll(async () => { await env?.close(); });
beforeEach(() => { reports = []; env.clk.now = START; });

const NONE = { firstPasses: 0, finished: 0, stopped: 0, errors: 0, budgetSpent: false };
/** `before` and `inside` see each of the worker's own transactions by its number, from 1, and can stop it or do something first. */
const worker = (o: { before?: (n: number) => unknown; inside?: (n: number) => unknown; db?: Env["database"]["db"]; budgetMs?: number } = {}) => {
  let n = 0;
  return createErasureWorker({
    service: async (work) => { const i = n += 1; await o.before?.(i); return env.service(async (tx) => { const out = await work(tx); await o.inside?.(i); return out; }); },
    db: o.db ?? env.database.db, business: undefined as never, clock: env.clk.clock, generateId: uid, budgetMs: o.budgetMs ?? 15_000, report: (e) => { reports = [...reports, e]; },
  });
};
const boom = (at: number) => (n: number) => { if (n === at) throw new Error("ravel@example.test broke it"); };
const row = (id: string) => env.one("SELECT * FROM erasure_requests WHERE id=$1", [id]);
const receipts = (t: string, contact: string) =>
  env.rows("SELECT actor_id, payload, result FROM actions WHERE tenant_id=$1 AND action_type=$2 AND target->>'id'=$3", [t, CUSTOMER_ERASURE_FINISH_ACTION, contact]);
const holds = async (contact: string) =>
  JSON.stringify([await env.rows("SELECT * FROM crm_contacts WHERE id=$1", [contact]), await env.rows("SELECT * FROM inbox_replies WHERE contact_id=$1", [contact])]);

/** A customer with a draft, and a request to delete them. */
async function asked(t = env.a, email = `ravel-${uid().slice(0, 8)}@example.test`) {
  const me = env.session(owners[t]!, t), erase = createErasureSession(env.deps(), { tenantId: t, actorId: owners[t]! });
  const contact = (await me.upsertContact({ displayName: "Ravel", email }, uid())).result.contact.id as string;
  const draft = (await me.draftReply({ contactId: contact, subject: "Hi", body: "Dear Ravel" }, uid())).result.id as string;
  const request = (await erase.requestCustomer(contact, uid())).result.request.id;
  return { t, me, erase, email, contact, draft, request };
}
const due = async () => { const p = await asked(); env.clk.now = START + DAY; return p; };

describe("a deletion that is due (DR-11, DR-12)", () => {
  it("waits for its time, takes two passes, and ends with one receipt that the log can read", async () => {
    const p = await asked(), same = await asked(env.b, p.email), w = worker();
    await same.erase.cancel(same.request, uid());
    env.clk.now = START + DAY - 1;
    expect(await w.run()).toEqual(NONE);
    env.clk.now = START + DAY;
    expect(await w.run()).toEqual({ ...NONE, firstPasses: 1 });
    expect(await row(p.request)).toMatchObject({
      status: "erasing", first_pass_at: new Date(START + DAY), last_pass_at: null, trace: { emails: [p.email], phones: [], ids: expect.arrayContaining([p.contact]) }, counts: { contact: 1, replies: 1 } });
    expect(await holds(p.contact)).not.toMatch(/ravel/i);
    // It has begun: nobody can take it back, and the API's login cannot read the trace.
    await expectErr(p.erase.cancel(p.request, uid()), "Conflict", "erasure_closed");
    await expect(env.runA("SELECT trace FROM erasure_requests")).rejects.toMatchObject({ code: "42501" });
    expect(await receipts(p.t, p.contact)).toEqual([]);

    // A draft that somebody was saving during the first pass has committed since.
    await env.exec("INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at) VALUES ($1,$2,$3,'email','Late','Ravel, late',$4,$5)",
      [p.t, uid(), p.contact, owners[p.t], new Date(START + DAY)]);
    env.clk.add(GAP - 1);
    expect(await w.run()).toEqual(NONE);
    env.clk.add(1);
    expect(await w.run()).toEqual({ ...NONE, finished: 1 });
    const ended = await row(p.request);
    expect(ended).toMatchObject({ status: "finished", trace: null, next_attempt_at: null, finished_at: new Date(START + DAY + GAP), counts: { contact: 1, replies: 2 } });
    expect(await holds(p.contact)).not.toMatch(/ravel/i);
    const [receipt, ...more] = await receipts(p.t, p.contact);
    expect(more).toEqual([]);
    expect(receipt).toMatchObject({ actor_id: erasureActorId(p.t), payload: { requestId: p.request } });
    expect(erasureFinishedSchema.parse({ actionId: uid(), result: receipt!["result"] }).result).toEqual({ outcome: "completed", counts: ended["counts"] });
    expect((await p.me.listActions({ limit: 1 })).items[0]).toMatchObject({
      actionType: "customer.erasure.finish", actor: { kind: "system", name: "erasure" }, target: { type: "contact", id: p.contact }, outcome: "completed" });
    // The same person at the neighbour is as they were, and there is nothing left to do.
    expect(await holds(same.contact)).toContain(p.email);
    env.clk.add(30 * DAY);
    expect([await w.run(), reports]).toEqual([NONE, []]);
  });

  it("works for a business whose plan has ended (PL-8)", async () => {
    const p = await asked(env.b);
    await env.exec("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) VALUES ($1,'studio','month','canceled',$2,$2,$2)",
      [p.t, new Date(START - DAY)]);
    try {
      env.clk.now = START + DAY; await worker().run(); env.clk.add(GAP);
      expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    } finally { await env.database.pool.query("DELETE FROM tenant_plans WHERE tenant_id=$1", [p.t]); }
  });

  it("leaves the same person alone when they are back as a new customer before the second pass", async () => {
    const p = await due();
    await worker().run();
    const back = (await p.me.upsertContact({ displayName: "Ravel", email: p.email }, uid())).result.contact.id as string;
    const draft = (await p.me.draftReply({ contactId: back, subject: "Welcome", body: "Back again" }, uid())).result.id as string;
    const approvals = () => env.rows("SELECT * FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY id", [p.t, draft]);
    const actions = () => env.rows("SELECT * FROM actions WHERE tenant_id=$1 AND payload::text LIKE $2 ORDER BY id", [p.t, `%${p.email}%`]);
    const before = [await holds(back), await approvals(), await actions()];
    expect([before[1]!.length, before[2]!.length]).toEqual([1, 1]);
    env.clk.add(GAP);
    expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    expect([await holds(back), await approvals(), await actions()]).toEqual(before);
  });
});

describe("what can go wrong", () => {
  it("is not finished while a message to somebody else that names the customer is on its way (DR-8)", async () => {
    const p = await due(), partner = (await p.me.upsertContact({ displayName: "Partner", email: `partner-${uid().slice(0, 8)}@example.test` }, uid())).result.contact.id as string;
    const id = (await p.me.draftReply({ contactId: partner, subject: "Hello", body: `Please write to ${p.email}` }, uid())).result.id as string;
    await p.me.approveReply(id, {}, uid());
    const events = () => env.cnt("outbox", "tenant_id=$1 AND payload::text LIKE $2", [p.t, `%${p.email}%`]);
    await worker().run(); env.clk.add(GAP);
    expect(await worker().run()).toEqual(NONE);
    expect(await row(p.request)).toMatchObject({ status: "erasing", attempts: 2, last_pass_at: null, trace: { emails: [p.email] }, next_attempt_at: new Date(env.clk.now + 4 * MINUTE) });
    expect([await events(), await receipts(p.t, p.contact)]).toEqual([1, []]);
    // It leaves, and the next try finds nothing in the way.
    await env.exec("UPDATE outbox SET processed_at=$2 WHERE payload->>'messageId'=$1", [id, new Date(env.clk.now)]);
    env.clk.add(4 * MINUTE);
    expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    expect([await row(p.request), await events(), (await receipts(p.t, p.contact)).length]).toMatchObject([{ status: "finished", trace: null }, 0, 1]);
  });

  it("starts again after a crash at any step, and still writes one receipt", async () => {
    const p = await due();
    const state = async () => { const r = await row(p.request); return [r["status"], r["first_pass_at"] !== null, r["last_pass_at"] !== null, (await receipts(p.t, p.contact)).length]; };
    // Right after the claim, and at the end of the pass: nothing is erased, and the next try waits a little longer each time.
    expect(await worker({ before: boom(2) }).run()).toEqual({ ...NONE, errors: 1 });
    expect(await worker().run()).toEqual(NONE);
    env.clk.add(2 * MINUTE);
    expect(await worker({ inside: boom(2) }).run()).toEqual({ ...NONE, errors: 1 });
    expect([await state(), (await holds(p.contact)).includes(p.email)]).toEqual([["erasing", false, false, 0], true]);
    env.clk.add(2 * MINUTE); expect(await worker().run()).toEqual(NONE);
    env.clk.add(2 * MINUTE); expect(await worker().run()).toEqual({ ...NONE, firstPasses: 1 });
    // In the second pass: the trace is still there for the next one.
    env.clk.add(GAP);
    expect(await worker({ inside: boom(2) }).run()).toEqual({ ...NONE, errors: 1 });
    expect([await state(), (await row(p.request))["trace"]]).toEqual([["erasing", true, false, 0], { emails: [p.email], phones: [], ids: expect.arrayContaining([p.contact]) }]);
    // Before the receipt, then between the receipt and the end of the request.
    env.clk.add(HOUR);
    const broken = { ...env.database.db, tenant: async () => { throw Object.assign(new Error(p.email), { code: "08006" }); } } as Env["database"]["db"];
    expect(await worker({ db: broken }).run()).toEqual({ ...NONE, errors: 1 });
    expect([await state(), (await row(p.request))["trace"]]).toEqual([["erasing", true, true, 0], null]);
    env.clk.add(2 * HOUR);
    expect(await worker({ before: boom(2) }).run()).toEqual({ ...NONE, errors: 1 });
    expect(await state()).toEqual(["erasing", true, true, 1]);
    env.clk.add(2 * HOUR);
    expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    expect(await state()).toEqual(["finished", true, true, 1]);
    // DR-19: what was reported names the request and the step, and holds none of the error's own words.
    expect(reports.map((r) => [r.step, r.attempts, r.code]))
      .toEqual([["first_pass", 1, "Error"], ["first_pass", 2, "Error"], ["last_pass", 4, "Error"], ["receipt", 5, "08006"], ["receipt", 6, "Error"]]);
    expect(reports.every((r) => r.tenantId === p.t && r.requestId === p.request)).toBe(true);
    expect(JSON.stringify(reports)).not.toMatch(/ravel/i);
  });

  it("goes on with the next request when one fails, and stops at the end of its time", async () => {
    const [bad, good] = [await asked(), await due()].sort((a, b) => (a.request < b.request ? -1 : 1));
    expect(await worker({ before: boom(2) }).run()).toEqual({ ...NONE, firstPasses: 1, errors: 1 });
    expect([(await row(bad!.request))["first_pass_at"], (await row(good!.request))["first_pass_at"]]).toEqual([null, new Date(START + DAY)]);
    env.clk.add(HOUR);
    expect(await worker({ budgetMs: 1000, inside: () => { env.clk.add(600); } }).run()).toEqual({ ...NONE, firstPasses: 1, budgetSpent: true });
    env.clk.add(HOUR);
    expect(await worker().run()).toEqual({ ...NONE, finished: 2 });
  });

  it("does each step once when two workers run, and leaves a request to the run that has it", async () => {
    const [a, b] = [await asked(), await due()], both = await Promise.all([worker().run(), worker().run()]);
    expect([both.reduce((n, r) => n + r.firstPasses, 0), both.reduce((n, r) => n + r.errors, 0)]).toEqual([2, 0]);
    env.clk.add(GAP);
    // This run was so slow that a later one has claimed its request since: it must not touch it any more.
    const slow = worker({ before: async (n) => { if (n === 2) await env.exec("UPDATE erasure_requests SET attempts=attempts+1 WHERE attempts=2 AND id=ANY($1)", [[a.request, b.request]]); } });
    expect(await slow.run()).toEqual({ ...NONE, finished: 1 });
    expect([await row(a.request), await row(b.request)].map((r) => r["status"]).sort()).toEqual(["erasing", "finished"]);
    env.clk.add(2 * HOUR);
    expect(await worker().run()).toEqual({ ...NONE, finished: 1 });
    for (const p of [a, b]) expect([(await receipts(p.t, p.contact)).length, (await row(p.request))["counts"]]).toMatchObject([1, { contact: 1, replies: 1 }]);
  });

  it("leaves a request alone while an owner is taking it back (DR-5)", async () => {
    const p = await due();
    const cancelling = await holdWork(env.service, (tx) => tx.query("SELECT 1 FROM erasure_requests WHERE id=$1 FOR UPDATE", [p.request]));
    try { expect(await worker().run()).toEqual(NONE); } finally { cancelling.release(); await cancelling.done; }
    await p.erase.cancel(p.request, uid());
    env.clk.add(DAY);
    expect(await worker().run()).toEqual(NONE);
    expect(await holds(p.contact)).toContain(p.email);
  });
});

describe("the receipt (DR-12)", () => {
  it("is the worker's alone, and only for a deletion whose last pass is done", async () => {
    const p = await asked(), finish = (actor: string, t = p.t, contact = p.contact) =>
      directDispatch(env.deps(), t, actor, async () => undefined)(mkCmd(t, CUSTOMER_ERASURE_FINISH_ACTION, "contact", contact, { requestId: p.request }));
    await expectErr(finish(erasureActorId(p.t)), "NotFound");
    env.clk.now = START + DAY; await worker().run();
    await expectErr(finish(erasureActorId(p.t)), "Conflict");
    for (const actor of [owners[p.t]!, erasureActorId(env.b)]) await expectErr(finish(actor), "TenantDenied");
    await expectErr(finish(erasureActorId(env.b), env.b), "NotFound");
    expect(await receipts(p.t, p.contact)).toEqual([]);
  });
});
