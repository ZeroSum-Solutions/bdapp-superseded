// data-retention.md DR-17: what is emptied or removed because it is old, and what is not.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ORDER_REPLY_DRAFT_ACTION } from "@zs/contracts";
import { businessEvents } from "../src/automation/events.js";
import { blankText } from "../src/erasure/blank.js";
import { eraseCustomer } from "../src/erasure/customer.js";
import { COPIES_PER_STEP } from "../src/erasure/retention.js";
import {
  createAutomationAdmin, createFakeProvider, createRetentionWorker, createUnsubscribeSession, signUnsubscribeToken, type RetentionReport, type SignUpUsers,
} from "../src/index.js";
import { DAY, expectErr, holdLock, openTwoTenant, uid } from "./edge-helpers.js";
import { makeDeliveryWorker, SYNTH_UNSUB_SECRET } from "./kit.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), at = (ms: number) => new Date(START + ms), OLD = START + 90 * DAY + 1;
let env: Awaited<ReturnType<typeof openTwoTenant>>, owners: Record<string, string>, reports: RetentionReport[];
beforeAll(async () => {
  env = await openTwoTenant(START); owners = {};
  for (const t of [env.a, env.b]) {
    owners[t] = (await env.addMember(t, "owner")).userId;
    await env.exec("INSERT INTO wallets (tenant_id,balance,reserved,updated_at) VALUES ($1,10000,0,$2)", [t, at(0)]);
  }
});
afterAll(async () => { await env?.close(); });
beforeEach(() => { env.clk.now = START; reports = []; });

const s = (t = env.a) => env.session(owners[t]!, t), row = (table: string, id: string) => env.one(`SELECT * FROM ${table} WHERE id=$1`, [id]);
const put = async (table: string, r: Record<string, unknown>) => {
  const keys = Object.keys(r);
  await env.database.pool.query(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, Object.values(r));
};
const NOBODY: SignUpUsers = { due: async () => false, unused: async () => [], remove: async () => false };
const run = (o: { signUps?: SignUpUsers; budgetMs?: number; service?: typeof env.service; days?: { copies: number; signUps: number } } = {}) =>
  createRetentionWorker({ service: o.service ?? env.service, signUps: o.signUps ?? NOBODY, clock: env.clk.clock, report: (e) => { reports.push(e); }, ...(o.days ? { days: o.days } : {}) })
    .run(o.budgetMs ?? 10_000);
/** Where a word is still kept, as the admin sees it. */
const holding = async (word: string) => {
  const out: string[] = [];
  for (const t of ["actions", "outbox", "message_deliveries", "webhook_deliveries", "approvals", "inbox_replies", "crm_contacts"])
    if ((await env.database.pool.query(`SELECT 1 FROM ${t} x WHERE row_to_json(x)::text ILIKE '%'||$1||'%' LIMIT 1`, [word])).rowCount) out.push(t);
  return out;
};
const contact = async (name: string, t = env.a) => (await s(t).upsertContact({ displayName: name, email: `${name.toLowerCase()}@example.test`, phone: null }, uid())).result.contact.id as string;
/** Lets every message that waits go. */
async function deliver(provider = createFakeProvider({ clock: env.clk.clock })) {
  const w = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
  for (let i = 0; i < 6; i += 1) await w.runOnce();
}
async function approvedReply(name: string, t = env.a) {
  const c = await contact(name, t), id = (await s(t).draftReply({ contactId: c, subject: `Dear ${name}`, body: `${name}, we open at 9` }, uid())).result.id as string;
  const done = await s(t).approveReply(id, {}, uid());
  return { c, id, action: (await env.one<{ action_id: string }>("SELECT action_id FROM outbox WHERE payload->>'messageId'=$1", [id])).action_id, done };
}
const old = (o: object = {}) => ({ tenant_id: env.a, id: uid(), actor_id: owners[env.a], action_type: "crm.contact.upsert", target: JSON.stringify({ type: "contact", id: uid() }),
  payload: JSON.stringify({ displayName: "Tamsin" }), idempotency_key: uid(), result: JSON.stringify({ note: "Tamsin" }), created_at: at(0), ...o });

describe("copies that were kept for a retry", () => {
  it("empties them after 90 days in every business, and leaves the receipts, the customer and the Inbox as they were", async () => {
    const mine = await approvedReply("Ravel"), theirs = await approvedReply("Ravel", env.b);
    await deliver();
    const [endpoint, hook, waiting] = [uid(), uid(), uid()], event = (await env.one<{ id: string }>("SELECT id FROM outbox WHERE action_id=$1", [mine.action])).id;
    await put("webhook_endpoints", { tenant_id: env.a, id: endpoint, url: "https://hooks.example.test/x", scan_from: at(0), activated_at: at(0), created_by: owners[env.a], created_at: at(0), updated_at: at(0) });
    for (const [id, status, final_reason, type] of [[hook, "dead", "endpoint_gone", "message.received"], [waiting, "pending", null, "lead.created"]]) await put("webhook_deliveries", { tenant_id: env.a, id, endpoint_id: endpoint, outbox_id: event,
      event_type: type, event_id: uid(), body: JSON.stringify({ name: "Ravel" }), status, final_reason, next_attempt_at: at(0), last_error: "Ravel?", created_at: at(0), updated_at: at(0) });
    const log = async () => (await s().listActions({ limit: 100 })).items, everywhere = ["actions", "outbox", "message_deliveries", "webhook_deliveries", "approvals", "inbox_replies", "crm_contacts"];
    const delivery = await env.one<{ id: string }>("SELECT * FROM message_deliveries WHERE message_id=$1", [mine.id]);
    expect([await holding("Ravel"), delivery]).toEqual([everywhere, expect.objectContaining({ status: "sent", recipient_address: "ravel@example.test" })]);

    // Not a day early.
    env.clk.now = START + 90 * DAY;
    expect([await run(), await holding("Ravel")]).toEqual([{ emptied: 0, signUps: 0, errors: 0 }, everywhere]);
    env.clk.now = OLD; await contact("Ravello");
    const before = await log(), done = await run();
    expect(done).toEqual({ emptied: expect.any(Number), signUps: 0, errors: 0 });
    expect(await env.cnt("actions", "text_erased_at IS NULL AND created_at<$1", [at(1)])).toBe(0);
    // What is left: the records themselves, the address by which a later deletion finds the customer, and a webhook that has not gone yet.
    expect(await holding("Ravel, we")).toEqual(["inbox_replies"]);
    expect(await row("message_deliveries", delivery.id)).toEqual({ ...delivery, subject: null, body: "[erased]", last_error: null, request: { subject: null, text: "[erased]", headers: {} }, text_erased_at: new Date(OLD) });
    expect([(await row("webhook_deliveries", hook))["body"], (await row("webhook_deliveries", waiting))["body"]]).toEqual([{}, { name: "Ravel" }]);
    expect(await env.one("SELECT payload FROM outbox WHERE action_id=$1", [theirs.action])).toMatchObject({ payload: { messageId: theirs.id, contactId: theirs.c, channel: "email", body: "[erased]" } });
    // The log reads the same without any of it, and what came since is whole.
    expect(await log()).toEqual(before);
    expect(await holding("Ravello")).toEqual(["actions", "outbox", "crm_contacts"]);
    expect(await run()).toEqual({ emptied: 0, signUps: 0, errors: 0 });

    // A dead webhook has nothing left to send again.
    const admin = createAutomationAdmin(env.deps(), { keySecrets: { current: "k".repeat(40) }, urlPolicy: {} }, { tenantId: env.a, actorId: owners[env.a]! });
    await expectErr(admin.replayDelivery(hook, {}, uid()), "Conflict", "not_dead_letter");
  });

  it("does the same request once, however old it is, and gives up a key that names somebody", async () => {
    const [plain, named, called] = [uid(), "welcome wynn@example.test", "call +15550101234 back"], c = { displayName: "Wynn", email: "wynn@example.test", phone: null };
    for (const key of [plain, named, called]) await s().upsertContact(c, key);
    env.clk.now = OLD; await run();
    await expectErr(s().upsertContact(c, plain), "IdempotencyConflict");
    const before = await env.cnt("actions", "true");
    for (const key of [named, called]) await expectErr(s().upsertContact(c, key), "Conflict");
    expect(await env.cnt("actions", "true")).toBe(before);
    expect(await env.cnt("actions", "idempotency_key=ANY($1)", [[named, called]])).toBe(0);
    expect((await env.rows<{ ok: boolean }>("SELECT idempotency_key='redacted:'||id AS ok FROM actions WHERE result->'contact'->>'id'=(SELECT result->'contact'->>'id' FROM actions WHERE idempotency_key=$1) ORDER BY 1", [plain])).map((r) => r.ok)).toEqual([false, true, true]);
  });

  it("keeps what is still read: a message on its way, an order reply's draft, and the answers of a setup", async () => {
    // One that nobody has taken yet, one that an owner stopped, one whose answer never came, and two that the worker gave up on, for an operator to look up.
    const [unread, held, unknown, lost, broken] = [await approvedReply("Isolde"), await approvedReply("Isolda"), await approvedReply("Isolt"), await approvedReply("Isla"), await approvedReply("Iseult")];
    const event = async (action: string) => (await env.one<{ id: string }>("SELECT id FROM outbox WHERE action_id=$1", [action])).id;
    for (const [m, o] of [[held, { status: "pending" }], [unknown, { status: "uncertain", outcome_unknown: true }],
      [lost, { status: "dead", outcome_unknown: true, final_reason: "outcome_unknown" }], [broken, { status: "dead", final_reason: "worker_error" }]] as const) {
      await env.exec("UPDATE outbox SET processed_at=$2 WHERE action_id=$1", [m.action, at(0)]);
      await put("message_deliveries", { tenant_id: env.a, id: uid(), outbox_id: await event(m.action), message_id: m.id, channel: "email", purpose: "transactional", contact_id: m.c, action_id: m.action, subject: "Dear",
        body: "Isol, hello", next_attempt_at: at(400 * DAY), idempotency_key: uid(), created_at: at(0), updated_at: at(0), ...o });
    }
    const [draft, freed, setup, pipeline, room, page] = Array.from({ length: 6 }, () => uid());
    await put("actions", old({ id: draft, action_type: ORDER_REPLY_DRAFT_ACTION, result: JSON.stringify({ connectionId: uid(), orderId: "gid://1" }) }));
    await put("actions", old({ id: freed, action_type: ORDER_REPLY_DRAFT_ACTION, result: JSON.stringify({ connectionId: null, orderId: null }) }));
    await put("actions", old({ id: setup, action_type: "setup.apply" }));
    await put("crm_pipelines", { tenant_id: env.a, id: pipeline, name: "Setup" });
    await env.exec("INSERT INTO booking_resources (tenant_id,id,time_zone,slot_length_minutes,slot_step_minutes,buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,'UTC',30,30,0,0,0,60)", [env.a, room]);
    await put("booking_pages", { tenant_id: env.a, id: page, title: "Page", created_at: at(0) });
    await put("tenant_setups", { tenant_id: env.a, template_id: "crafts", template_version: 1, action_id: setup, pipeline_id: pipeline, resource_id: room, booking_page_id: page, applied_at: at(0) });

    env.clk.now = OLD; await run();
    const kept = async (ids: readonly (string | undefined)[], table = "actions", by = "id") => Promise.all(ids.map((id) => env.cnt(table, `${by}=$1 AND text_erased_at IS NULL`, [id])));
    const messages = [unread, held, unknown, lost, broken].map((m) => m.action);
    expect([await kept([draft, freed, setup]), await kept(messages), await kept(messages, "outbox", "action_id"), await kept(messages, "message_deliveries", "action_id")]).toEqual([[1, 0, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [0, 1, 1, 1, 1]]);
    // Its approval ended long ago, so the worker settles the one that waited without sending it. The next call empties that.
    await env.exec("UPDATE message_deliveries SET next_attempt_at=$2 WHERE action_id=$1", [held.action, at(0)]);
    await deliver();
    expect(await env.one("SELECT status, final_reason FROM message_deliveries WHERE action_id=$1", [held.action])).toEqual({ status: "blocked", final_reason: "approval_revoked" });
    await env.exec("UPDATE message_deliveries SET outcome_unknown=false, final_reason='settled_not_sent' WHERE action_id=ANY($1::uuid[])", [[lost.action, broken.action]]);
    await run();
    const over = [held.action, lost.action, broken.action];
    expect([await kept(over), await kept(over, "outbox", "action_id"), await kept(over, "message_deliveries", "action_id")]).toEqual([[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
  });

  it("still tells a webhook what a deal was worth when it is won later (activepieces.md W-4)", async () => {
    const [pipelineId, open, won] = [uid(), uid(), uid()], contactId = await contact("Orla");
    await put("crm_pipelines", { tenant_id: env.a, id: pipelineId, name: "Sales" });
    for (const [id, name, position, outcome] of [[open, "New", 0, "open"], [won, "Won", 1, "won"]]) await put("crm_stages", { tenant_id: env.a, id, pipeline_id: pipelineId, name, position, outcome });
    const { id } = (await s().createDeal({ contactId, pipelineId, stageId: open, title: "Gutters" }, uid())).result;
    await s().setDealDetails(id, { expectedRevision: 1, value: { amountMinor: 5_000, currency: "USD" }, leadSource: null }, uid());
    env.clk.now = OLD; await run();
    expect(await env.cnt("outbox", "payload->'result'->>'id'=$1 AND text_erased_at IS NOT NULL", [id])).toBe(2);
    const moved = await s().moveDealStage(id, { pipelineId, stageId: won, expectedRevision: 2 }, uid());
    const event = await env.one("SELECT * FROM outbox WHERE action_id=$1", [moved.actionId]);
    expect(await env.service((tx) => businessEvents(tx, event as never))).toMatchObject([{ type: "deal.won", data: { title: "Gutters", valueMinor: 5_000, currency: "USD" } }]);
  });

  it("answers a second click on an old unsubscribe link that it is done", async () => {
    const m = await approvedReply("Perrin"); await deliver();
    const { id: deliveryId } = await env.one<{ id: string }>("SELECT id FROM message_deliveries WHERE message_id=$1", [m.id]);
    const link = createUnsubscribeSession(env.deps(), { current: SYNTH_UNSUB_SECRET }), token = signUnsubscribeToken(SYNTH_UNSUB_SECRET, { tenantId: env.a, deliveryId });
    expect(await link.unsubscribe(token)).toMatchObject({ suppressed: true, changed: true });
    env.clk.now = OLD; await run();
    expect(await link.unsubscribe(token)).toEqual({ channel: "email", suppressed: true, changed: false });
    // An owner who has let them back in since does not have that undone by a link this old: it says no instead of pretending.
    await env.database.pool.query("UPDATE suppressions SET address='somebody@example.test' WHERE tenant_id=$1 AND address='perrin@example.test'", [env.a]);
    await expectErr(link.unsubscribe(token), "IdempotencyConflict");
  });

  it("leaves nothing that a later deletion of the customer would miss", async () => {
    const c = await contact("Sorrel"), key = "sorrel-example-test welcome", keyed = uid();
    await put("actions", old({ id: keyed, idempotency_key: "ask (555) 010 4477", target: JSON.stringify({ type: "contact", id: c }), payload: "{}", result: "{}" }));
    await s().draftReply({ contactId: c, subject: "Hi", body: "Dear Sorrel" }, key);
    env.clk.now = OLD; await run();
    const marked = (await row("actions", keyed))["text_erased_at"];
    env.clk.now = OLD + DAY;
    const { counts } = await env.service((tx) => eraseCustomer(tx, { tenantId: env.a, contactId: c, known: { emails: ["sorrel@example.test"], phones: ["5550104477"], ids: [c] } }, new Date(env.clk.now)));
    expect([counts["replies"], await holding("Dear Sorrel"), await holding("sorrel@example")]).toEqual([1, [], []]);
    expect((await row("actions", keyed))["text_erased_at"]).toEqual(marked);
  });
});

describe("a call of the worker", () => {
  const many = async (n: number, t: string) => { await env.database.pool.query(`INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
    SELECT $1,gen_random_uuid(),$2,'crm.contact.upsert','{"type":"contact","id":"x"}','{"note":"Bramble"}',gen_random_uuid()::text,'{}',$3 FROM generate_series(1,$4)`, [t, owners[t], at(0), n]); };
  const left = () => env.cnt("actions", "payload->>'note'='Bramble'");

  it("goes on in steps of a fixed size until all are done, or its time is up", async () => {
    await many(COPIES_PER_STEP + 1, env.a); await many(COPIES_PER_STEP, env.b); env.clk.now = OLD;
    let steps = 0;
    const slow: typeof env.service = async (work) => { steps += 1; env.clk.now += 600; return env.service(work); };
    expect(await run({ service: slow, budgetMs: 1_000 })).toMatchObject({ errors: 0 });
    expect([steps, await left()]).toEqual([2, expect.any(Number)]);
    expect(await left()).toBeGreaterThan(0);
    expect(await run({ budgetMs: 0, signUps: { ...NOBODY, due: async () => { throw new Error("asked without time"); } } })).toEqual({ emptied: 0, signUps: 0, errors: 0 });
    await run(); expect(await left()).toBe(0);
  });

  it("does not wait for a row that somebody has, and does not stop at a kind that fails", async () => {
    await many(2, env.a); const [{ id }] = await env.rows<{ id: string }>("SELECT id FROM actions WHERE payload->>'note'='Bramble'") as [{ id: string }];
    env.clk.now = OLD;
    const lock = await holdLock(env.service, "SELECT 1 FROM actions WHERE id=$1 FOR UPDATE", [id]);
    try { expect([(await run()).errors, await left()]).toEqual([0, 1]); } finally { lock.release(); await lock.done; }
    let n = 0;
    const broken: typeof env.service = async (work) => { if (n++ === 0) throw new Error("Bramble broke it"); return env.service(work); };
    await put("webhook_deliveries", { ...(await env.one("SELECT * FROM webhook_deliveries WHERE status='pending'")), id: uid(), event_id: uid(), event_type: "booking.created", body: "{\"a\":1}", status: "dead", final_reason: "endpoint_gone" });
    expect(await run({ service: broken })).toEqual({ emptied: 1, signUps: 0, errors: 1 });
    expect([reports, await left()]).toEqual([[{ step: "actions", code: "Error" }], 1]);
    await run(); expect(await left()).toBe(0);
  });

  it("follows the times that it is given", async () => {
    await many(1, env.a); env.clk.now = START + 30 * DAY + 1;
    await run({ days: { copies: 31, signUps: 30 } }); expect(await left()).toBe(1);
    await run({ days: { copies: 30, signUps: 30 } }); expect(await left()).toBe(0);
  });
});

describe("sign-ups that nobody finished (sign-up.md SU-4)", () => {
  const user = (email: string) => ({ id: uid(), email });
  it("removes their users, and nobody whom a business waits for", async () => {
    const [lone, gone, invited, member, promised, last] = ["Lone@example.test", "gone@example.test", "Invited@example.test", "member@example.test", "promised@example.test", "last@example.test"].map(user);
    const people = [lone!, gone!, invited!, member!, promised!, last!], removed: [string, Date][] = [];
    for (const [email, userId] of [["invited@example.test", null], ["else@example.test", member!.id]])
      await put("tenant_members", { tenant_id: env.b, id: uid(), email, user_id: userId, role: "staff", created_at: at(0), updated_at: at(0) });
    await env.exec("UPDATE tenants SET provisioning_owner_email='promised@example.test' WHERE tenant_id=$1", [env.b]);
    const signUps: SignUpUsers = {
      due: async () => true, unused: async (before) => { expect(before).toEqual(at(-30 * DAY)); return people; },
      remove: async (id, before) => { if (id === gone!.id) return false; removed.push([id, before]); return true; },
    };
    expect(await run({ signUps })).toEqual({ emptied: 0, signUps: 2, errors: 0 });
    expect(removed).toEqual([[lone!.id, at(-30 * DAY)], [last!.id, at(-30 * DAY)]]);
    expect(await run({ signUps: { ...signUps, due: async () => false } })).toEqual({ emptied: 0, signUps: 0, errors: 0 });
  });

  it("tells the list how much time is left", async () => {
    let asked: boolean[] = [];
    await run({ budgetMs: 1_000, signUps: { ...NOBODY, due: async () => true, unused: async (_before, inTime) => { asked = [inTime()]; env.clk.now += 1_000; asked = [...asked, inTime()]; return []; } } });
    expect(asked).toEqual([true, false]);
  });

  it("stops at its time, and says that it failed without an address", async () => {
    const people = [user("one@example.test"), user("two@example.test")];
    const slow: SignUpUsers = { due: async () => true, unused: async () => people, remove: async () => { env.clk.now += 1_000; return true; } };
    expect((await run({ signUps: slow, budgetMs: 1_000 })).signUps).toBe(1);
    expect(await run({ signUps: { ...slow, remove: async () => { throw new TypeError("one@example.test"); } } })).toEqual({ emptied: 0, signUps: 0, errors: 1 });
    expect(reports).toEqual([{ step: "sign_ups", code: "TypeError" }]);
  });
});

it("says what is left of an event in the words of blankText only", () => {
  expect(blankText({ messageId: "0b9d7a52-6b6c-4c0f-9f0a-1c2d3e4f5a6b", body: "Dear Ravel" })).toEqual({ messageId: "0b9d7a52-6b6c-4c0f-9f0a-1c2d3e4f5a6b", body: "[erased]" });
});
