// Order replies from Faire, by an owner's link (connections.md C-34, C-44): real drafts, real worker, a fake Faire. Synthetic buyers.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  browserBindingFor, createBuyerLinkSession, createConnectionsCallback, createConnectionsSession, createLocalConnectorPort, createOauthWorker,
  createFakeProvider, eraseStoreBuyer, memberDispatch, type ConnectionsWorkerReport, type EdgeDependencies,
} from "../../src/index.js";
import { NEVER_APPROVED_ACTIONS } from "../../src/approvals/policy.js";
import { parseSealKeys } from "../../src/shopify/seal.js";
import { createTestEnv, expectErr, makeDeliveryWorker, mkCmd, type TestEnv } from "../kit.js";
import { FakeComposio } from "./fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "./fake-oauth.js";
import { CALLBACK_URL, NATIVE_TIER_STUB, makeWorker, type TestClock } from "./harness.js";

const NOW = "2026-12-01T09:00:00.000Z", STATE = `conn-state-${"e".repeat(32)}`;
const ORDER = "/external-api/v2/orders/bo_abc123", SHOP = "/external-api/v2/retailers/public/r_77", BRAND = "/external-api/v2/brands/profile";
const ANN = "ann@cornershop.example", TRACK = "1Z999", CHANGED = { reason: "concurrent_update" }, GONE = { reason: "order_reply_address" };
const KEYS = parseSealKeys({ current: randomBytes(32).toString("base64"), currentId: "k1" });
interface Who { tenantId: string; userId: string }
let env: TestEnv, fake: FakeOauth, reports: ConnectionsWorkerReport[], worker: ReturnType<typeof makeWorker>, charged = 0;

const build = (replies: boolean, links: boolean | undefined) => {
  const { clock } = env, report = (e: ConnectionsWorkerReport) => { reports.push(e); };
  const oauth = createOauthWorker({ service: (w) => env.service(w), newId: randomUUID, clock, sleep: async () => undefined, fetch: fake.fetch, report,
    config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL, buyerLinks: replies && links === true } });
  return makeWorker(env.database, new FakeComposio(), clock as TestClock, {}, reports, NATIVE_TIER_STUB, oauth, replies, links);
};
type Switches = Partial<Pick<NonNullable<EdgeDependencies["connections"]>, "orderReplies" | "orderReplyLinks" | "oauthToolkits">>;
const connections = (o: Switches = {}): NonNullable<EdgeDependencies["connections"]> => ({
  orderReplies: true, orderReplyLinks: true, connector: createLocalConnectorPort(worker), stateSecrets: { current: STATE },
  limiter: { take: async () => { charged += 1; return { ok: true }; } }, oauthToolkits: ["etsy", "faire"], ...o,
});
const s = (w: Who, o: Switches = {}) => env.session(w.tenantId, w.userId, { connections: connections(o) });
const links = (w: Who, o: Switches = {}) => createBuyerLinkSession(env.deps({ connections: connections(o) }), { tenantId: w.tenantId, actorId: w.userId });
const business = async (): Promise<Who> => {
  const { tenantId } = await env.freshTenant(), m = await env.addMember(tenantId, "owner");
  await env.credit(tenantId, 1000);
  return { tenantId, userId: m.userId };
};
const connect = async (w: Who, toolkit: "faire" | "etsy" = "faire") => {
  const deps = env.deps({ connections: connections() }), as = createConnectionsSession(deps, { tenantId: w.tenantId, actorId: w.userId });
  const key = randomBytes(32).toString("base64url"), begun = await as.start(toolkit, { browserBinding: browserBindingFor(key) });
  const out = await createConnectionsCallback(deps).callback({ attempt: begun.attempt, browserKey: key, ...fake.consent(begun.authorizeUrl) });
  if (out.kind !== "confirm") throw new Error(`expected confirm, got ${JSON.stringify(out)}`);
  const { grantId } = await as.pending(out.grant);
  return (await as.confirm(out.grant, { grantId })).id;
};
const disconnect = (w: Who, id: string) =>
  createConnectionsSession(env.deps({ connections: connections() }), { tenantId: w.tenantId, actorId: w.userId }).disconnect(id, randomUUID());
const customer = async (w: Who, email = ANN) => (await s(w).upsertContact({ displayName: "Ann", email }, randomUUID())).result.contact.id;
const YES = { orderNumber: "ABC123", buyerId: "r_77", email: ANN };
const link = (w: Who, contactId: string, over = {}, key: string = randomUUID()) => links(w).create(contactId, { ...YES, ...over }, key);
/** Our own random IDs can hold any six hex digits, such as the order number looked for. */
const noIds = (v: unknown) => JSON.stringify(v).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "ID");
const endLink = async (w: Who, contactId: string, key: string = randomUUID()) =>
  links(w).end(contactId, { linkId: (await links(w).get(contactId)).link!.id }, key);
const draft = (w: Who, contactId: string, orderNumber = "#ABC123", o: Switches = {}) => s(w, o).draftOrderReply({ contactId, orderNumber }, randomUUID());
const bodyOf = async (id: string) => (await env.one<{ body: string }>("SELECT body FROM inbox_replies WHERE id=$1", [id])).body;
const reads = (path: string) => fake.calls.filter((c) => c.url.pathname === path).length;
const patch = (path: string, over: Record<string, unknown>) => { fake.reads[path] = { ...(fake.reads[path] as object), ...over }; };
const linkRows = (contactId: string) => env.rows<Record<string, unknown>>(
  "SELECT id, buyer_id, buyer_name, contact_email, end_reason FROM buyer_links WHERE contact_id=$1 ORDER BY linked_at", [contactId]);
const statuses = async (replyId: string) =>
  (await env.rows<{ status: string }>("SELECT status FROM approvals WHERE target_id=$1 ORDER BY requested_at", [replyId])).map((r) => r.status);
const everywhere = async (tenantId: string) => {
  const pool = env.database.pool, tables = (await pool.query<{ t: string }>(`SELECT c.relname AS t FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND a.attname='tenant_id' AND NOT a.attisdropped`)).rows;
  expect(tables.length).toBeGreaterThan(20);
  let all = "";
  for (const { t } of tables) all += JSON.stringify((await pool.query(`SELECT to_jsonb(x) AS r FROM public."${t}" x WHERE tenant_id=$1`, [tenantId])).rows);
  return all;
};
/** A business with Faire connected and one customer; `linked` ties them to the retailer of ABC123. */
const setUp = async (linked = true) => {
  const w = await business(), connectionId = await connect(w), contactId = await customer(w);
  if (linked) await link(w, contactId);
  return { w, connectionId, contactId };
};

beforeAll(async () => { env = await createTestEnv(NOW); }, 120_000);
afterAll(async () => { await env?.close(); });
beforeEach(() => { env.setNow(NOW); fake = new FakeOauth(); reports = []; worker = build(true, true); charged = 0; });

describe("making a link (C-44)", () => {
  it("shows whose order it is and writes nothing, then links on the owner's yes, with only our own IDs in the log", async () => {
    const { w, connectionId, contactId } = await setUp(false);
    expect(await links(w).preview(contactId, { orderNumber: "#abc123" })).toEqual({ buyer: { id: "r_77", name: "Corner Shop" }, email: ANN });
    expect([await linkRows(contactId), await links(w).get(contactId)]).toEqual([[], { link: null }]);
    const { result } = await link(w, contactId);
    expect(result).toEqual({ linkId: result.linkId, contactId, connectionId });
    expect(await links(w).get(contactId)).toEqual({ link: { id: result.linkId, toolkit: "faire", buyer: { id: "r_77", name: "Corner Shop" }, email: ANN,
      linkedAt: NOW, expiresAt: "2027-12-01T09:00:00.000Z", status: "active" } });
    const log = JSON.stringify([await env.rows("SELECT * FROM actions WHERE tenant_id=$1 AND action_type LIKE 'connection.buyer-link%'", [w.tenantId]),
      await env.rows("SELECT * FROM outbox WHERE tenant_id=$1 AND event_type LIKE 'connection.buyer-link%'", [w.tenantId]), reports]);
    expect(log).toContain(result.linkId);
    for (const hidden of ["r_77", "Corner Shop", ANN, "abc123", "ABC123", BUYER.name, BUYER.street]) expect(log).not.toContain(hidden);
  });

  it("refuses when the retailer or the address is no longer what the owner was shown", async () => {
    const { w, contactId } = await setUp(false);
    await expectErr(link(w, contactId, { buyerId: "r_78" }), "Conflict", CHANGED);
    await expectErr(link(w, contactId, { email: "other@example.com" }), "Conflict", CHANGED);
    // Also when either changes while Faire answers.
    fake.gate = async (step) => { if (step === "read") await env.setAddr(w.tenantId, contactId, "normalized_email", "new@example.com"); };
    await expectErr(link(w, contactId), "Conflict", CHANGED);
    fake.gate = null; await env.setAddr(w.tenantId, contactId, "normalized_email", ANN);
    patch(ORDER, { retailer_id: "r_78" });
    fake.reads["/external-api/v2/retailers/public/r_78"] = { retailer_id: "r_78", name: "Other Shop" };
    await expectErr(link(w, contactId), "Conflict", CHANGED);
    expect(await linkRows(contactId)).toEqual([]);
  });

  it("keeps one link for a customer, lets one of two at once win, and replaces an expired one", async () => {
    const { w, contactId } = await setUp(false);
    const both = await Promise.allSettled([link(w, contactId), link(w, contactId)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ details: { reason: "already_linked" } });
    await expectErr(link(w, contactId), "Conflict", { reason: "already_linked" });
    env.setNow("2027-12-01T09:00:00.000Z");
    expect((await links(w).get(contactId)).link?.status).toBe("expired");
    await link(w, contactId);
    expect(await linkRows(contactId)).toMatchObject([
      { buyer_id: null, buyer_name: null, contact_email: null, end_reason: "replaced" }, { buyer_id: "r_77", end_reason: null }]);
  });

  it("gives a repeated key its first answer without asking Faire, and refuses the key for anything else", async () => {
    const { w, contactId } = await setUp(false), key = randomUUID(), first = await link(w, contactId, {}, key), calls = fake.calls.length;
    expect((await link(w, contactId, {}, key)).result).toEqual(first.result);
    for (const over of [{ buyerId: "r_78" }, { email: "other@example.com" }]) await expectErr(link(w, contactId, over, key), "IdempotencyConflict");
    await expectErr(link(w, await customer(w, "bob@example.com"), {}, key), "IdempotencyConflict");
    expect(fake.calls.length).toBe(calls);
  });

  it("says why Faire could not be asked, and that a number is no order only when the brand still answers", async () => {
    const { w, connectionId, contactId } = await setUp(false), look = (n = "ABC123") => links(w).preview(contactId, { orderNumber: n });
    await expectErr(look("ZZZ"), "Conflict", { reason: "order_not_found" });
    await expectErr(look("A-1"), "Conflict", { reason: "order_not_found" });
    fake.reads[BRAND] = { brand_id: "b_other", name: "Other" };
    await expect(look("ZZZ")).rejects.toMatchObject({ kind: "unavailable" });
    fake.reads[SHOP] = { retailer_id: "r_9", name: "Wrong" };
    await expect(look()).rejects.toMatchObject({ kind: "unavailable" });
    delete fake.reads[SHOP]; // A retailer without a public profile.
    await expect(look()).rejects.toMatchObject({ kind: "unavailable" });
    fake.override({ step: "read", status: 403 });
    await expectErr(look(), "Conflict", { reason: "order_access_denied" });
    await disconnect(w, connectionId);
    await expectErr(look(), "Conflict", { reason: "store_not_connected" });
  });

  it("is for owners of this business only, and never a proposal", async () => {
    const { w, contactId } = await setUp(), other = await business();
    const staff = { tenantId: w.tenantId, userId: (await env.addMember(w.tenantId, "staff")).userId }, calls = fake.calls.length;
    for (const who of [staff, { ...other, tenantId: w.tenantId }]) for (const go of [() => links(who).preview(contactId, { orderNumber: "ABC123" }),
      () => link(who, contactId), () => links(who).get(contactId), () => links(who).end(contactId, { linkId: randomUUID() }, randomUUID())]) await expectErr(go(), "TenantDenied");
    for (const go of [() => links(other).preview(contactId, { orderNumber: "ABC123" }), () => link(other, contactId), () => links(other).get(contactId),
      () => links(other).end(contactId, { linkId: randomUUID() }, randomUUID())]) await expectErr(go(), "TenantDenied");
    expect(fake.calls.length).toBe(calls);
    for (const type of ["connection.buyer-link.create", "connection.buyer-link.end"]) expect(NEVER_APPROVED_ACTIONS.has(type)).toBe(true);
    // Dispatched by hand, without the answer of a lookup, it links nobody.
    const bob = await customer(w, "bob@example.com");
    await expectErr(memberDispatch(env.deps({ connections: connections() }), { tenantId: w.tenantId, actorId: w.userId })(
      mkCmd(w.tenantId, "connection.buyer-link.create", "contact", bob, { linkId: randomUUID(), contactId: bob, connectionId: randomUUID() })), "ValidationFailed");
    expect([(await links(w).get(contactId)).link?.status, await linkRows(bob)]).toEqual(["active", []]);
  });

  it("is not there unless both switches and the toolkit are on", async () => {
    const { w, contactId } = await setUp(), calls = fake.calls.length;
    for (const o of [{ orderReplyLinks: false }, { orderReplies: false }, { oauthToolkits: ["etsy"] }] as Switches[]) for (const go of [
      () => links(w, o).preview(contactId, { orderNumber: "ABC123" }), () => links(w, o).create(contactId, YES, randomUUID()), () => links(w, o).get(contactId),
      () => links(w, o).end(contactId, { linkId: randomUUID() }, randomUUID())]) await expectErr(go(), "NotFound");
    for (const [replies, on] of [[true, false], [true, undefined], [false, true]] as const) {
      worker = build(replies, on);
      expect(await worker.orderBuyer({ tenantId: w.tenantId, toolkit: "faire", orderNumber: "ABC123" })).toEqual({ outcome: "off" });
      expect(await worker.orderLookup({ tenantId: w.tenantId, toolkit: "faire", orderNumber: "ABC123", buyerId: "r_77" })).toEqual({ outcome: "off" });
    }
    expect(fake.calls.length).toBe(calls);
  });

  it("asks Faire for a retailer's name only where both switches are on (C-40)", async () => {
    for (const [replies, on] of [[true, true], [true, false], [false, true]] as const) {
      worker = build(replies, on);
      const w = await business(), as = createConnectionsSession(env.deps({ connections: connections() }), { tenantId: w.tenantId, actorId: w.userId });
      const { authorizeUrl } = await as.start("faire", { browserBinding: browserBindingFor(randomBytes(32).toString("base64url")) });
      expect(new URL(authorizeUrl).searchParams.getAll("scope")).toEqual(["READ_BRAND", "READ_ORDERS", "READ_SHIPMENTS", ...(replies && on ? ["READ_RETAILER"] : [])]);
    }
  });
});

describe("who a Faire order is told to (C-31, C-44)", () => {
  it("drafts for the linked customer, with one read of the order, and names no buyer", async () => {
    const { w, connectionId, contactId } = await setUp(), before = fake.count("read"); charged = 0;
    const { result } = await draft(w, contactId), body = await bodyOf(result.replyId);
    expect(result).toMatchObject({ matched: true, connectionId, orderId: "bo_abc123" });
    expect(body).toContain("#ABC123"); expect(body).toContain(TRACK);
    for (const hidden of [BUYER.name, BUYER.street, BUYER.message, "Corner Shop", "r_77"]) expect(body).not.toContain(hidden);
    expect([fake.count("read") - before, charged, fake.calls.at(-1)!.url.pathname]).toEqual([1, 1, ORDER]);
  });

  it("discloses nothing of another retailer's order: worded as one that is not there, and in no table or log", async () => {
    const { w, contactId } = await setUp();
    patch(ORDER, { retailer_id: "r_4242" }); reports.length = 0;
    const wrong = (await draft(w, contactId)).result, absent = (await draft(w, contactId, "ZZZ999")).result;
    expect([wrong, absent]).toMatchObject(Array(2).fill({ matched: false, connectionId: null, orderId: null }));
    expect(await bodyOf(wrong.replyId)).toBe(await bodyOf(absent.replyId));
    const all = `${await everywhere(w.tenantId)}${JSON.stringify(reports)}`;
    for (const secret of ["r_4242", "bo_abc123", TRACK, BUYER.name, BUYER.street, BUYER.message]) expect(all).not.toContain(secret);
    expect(noIds(reports)).not.toMatch(/r_77|Corner|abc123|zzz999|@/i);
    expect(reports[1]).toEqual({ ...reports[0], ms: (reports[1] as { ms: number }).ms });
  });

  it("never asks Faire for a customer without a live link, and the store does not count", async () => {
    const { w, connectionId, contactId } = await setUp(), bob = await customer(w, "bob@example.com");
    const silent = async (id: string, why: string) => {
      const calls = fake.calls.length;
      await expectErr(draft(w, id), "Conflict", { reason: "store_not_connected" });
      expect(fake.calls.length, why).toBe(calls);
    };
    await silent(bob, "no link");
    await env.setAddr(w.tenantId, contactId, "normalized_email", "new@example.com");
    expect((await links(w).get(contactId)).link?.status).toBe("address_changed");
    await silent(contactId, "another address");
    await env.setAddr(w.tenantId, contactId, "normalized_email", ANN);
    env.setNow("2027-12-01T09:00:00.000Z"); await silent(contactId, "expired"); env.setNow(NOW);
    await endLink(w, contactId); await silent(contactId, "ended");
    await link(w, contactId); await disconnect(w, connectionId); await silent(contactId, "disconnected");
  });

  it("asks nobody and says what it said before when either switch is off", async () => {
    const { w, contactId } = await setUp(), calls = fake.calls.length;
    await expectErr(draft(w, contactId, "ABC123", { orderReplyLinks: false }), "Conflict", { reason: "store_not_connected" });
    await expectErr(draft(w, contactId, "ABC123", { orderReplies: false }), "NotFound");
    await expectErr(draft(w, contactId, "ABC123", { orderReplyLinks: false, oauthToolkits: ["faire"] }), "NotFound");
    worker = build(true, false);
    await expectErr(draft(w, contactId), "NotFound");
    expect(fake.calls.length).toBe(calls);
  });

  it("adds Faire to the other stores, and says no match only when Faire answered too", async () => {
    const { w, connectionId, contactId } = await setUp(); await connect(w, "etsy");
    const bob = await customer(w, "bob@example.com");
    expect((await draft(w, contactId)).result).toMatchObject({ matched: true, connectionId });
    expect((await draft(w, contactId, "999")).result.matched).toBe(false);
    fake.override({ step: "read", path: /^\/external-api/, status: 500, times: 9 });
    await expect(draft(w, contactId, "999")).rejects.toMatchObject({ kind: "unavailable" });
    // A customer without a link hears nothing of Faire's trouble.
    expect((await draft(w, bob, "999")).result.matched).toBe(false);
    fake.clearOverrides(); fake.override({ step: "read", path: /^\/external-api/, status: 401, times: 9 });
    await expectErr(draft(w, contactId, "999"), "Conflict", { reason: "store_needs_reconnect" });
    await expectErr(draft(w, contactId, "999"), "Conflict", { reason: "store_needs_reconnect" });
    expect((await links(w).get(contactId)).link?.status).toBe("active");
  });

  it("never guesses from an answer it cannot use", async () => {
    const { w } = await setUp();
    for (const over of [{ id: "bo_other" }, { display_id: "OTHER" }, { retailer_id: null }, { retailer_id: "77" }, { created_at: null }, { created_at: "soon" }]) {
      fake.reads[ORDER] = { ...(new FakeOauth().reads[ORDER] as object), ...over };
      expect(await worker.orderLookup({ tenantId: w.tenantId, toolkit: "faire", orderNumber: "ABC123", buyerId: "r_77" }), JSON.stringify(over)).toEqual({ outcome: "unavailable" });
    }
  });

  it("drops the order when the link changes while Faire answers", async () => {
    const { w, contactId } = await setUp();
    for (const again of [false, true]) {
      let once = true;
      fake.gate = async (step) => {
        if (step !== "read" || !once) return;
        once = false; await endLink(w, contactId);
        if (again) await link(w, contactId); // The same retailer, by a new yes: still not the link that was asked about.
      };
      await expectErr(draft(w, contactId), "Conflict", CHANGED);
      expect(once).toBe(false); fake.gate = null;
      if (!again) await link(w, contactId);
    }
    expect(await env.count("SELECT 1 FROM inbox_replies WHERE tenant_id=$1", [w.tenantId])).toBe(0);
  });

  it("maps every state in our words, and makes up nothing", async () => {
    const { w } = await setUp(), parcel = [{ carrier: "UPS", tracking_code: "1Z" }];
    const look = async (state: unknown, shipments: unknown) => {
      patch(ORDER, { state, shipments });
      const a = await worker.orderLookup({ tenantId: w.tenantId, toolkit: "faire", orderNumber: "ABC123", buyerId: "r_77" });
      if (a.outcome !== "matched") throw new Error(a.outcome);
      return [a.order.progress, a.order.cancelled, a.order.shipments[0]?.status];
    };
    for (const [state, none, some, parcelState] of [
      ["NEW", "not_shipped", "unknown", "unknown"], ["BACKORDERED", "not_shipped", "unknown", "unknown"], ["PENDING_RETAILER_CONFIRMATION", "not_shipped", "unknown", "unknown"],
      ["PROCESSING", "preparing", "unknown", "unknown"], ["PRE_TRANSIT", "unknown", "unknown", "unknown"], ["IN_TRANSIT", "shipped", "shipped", "shipped"],
      ["DELIVERED", "shipped", "shipped", "delivered"], ["CANCELED", "unknown", "unknown", "unknown"], ["constructor", "unknown", "unknown", "unknown"], [null, "unknown", "unknown", "unknown"],
    ] as const) {
      expect(await look(state, null), String(state)).toEqual([none, state === "CANCELED", undefined]);
      expect(await look(state, parcel), String(state)).toEqual([some, state === "CANCELED", parcelState]);
    }
  });
});

describe("a reply rests on its link until it is sent (C-44)", () => {
  const requestSend = (w: Who, replyId: string) => s(w).requestApproval({ summary: "Send it", action: { actionType: "inbox.reply.send",
    target: { type: "inbox_reply", id: replyId }, payload: { replyId } } }, randomUUID());
  const sends = (replyId: string) => env.count("SELECT 1 FROM outbox WHERE event_type='message.send_requested' AND payload->>'messageId'=$1", [replyId]);

  it("is sent while the link is live", async () => {
    const { w, contactId } = await setUp(), { replyId } = (await draft(w, contactId)).result;
    await s(w).approveReply(replyId, {}, randomUUID());
    expect([await statuses(replyId), await sends(replyId)]).toEqual([["approved"], 1]);
  });

  it("loses its approval when the link ends, and cannot be proposed, approved or sent again, not even by a new link", async () => {
    const { w, contactId } = await setUp(), { replyId } = (await draft(w, contactId)).result, key = randomUUID();
    const linkId = (await links(w).get(contactId)).link!.id, ended = await links(w).end(contactId, { linkId }, key);
    expect((await links(w).end(contactId, { linkId }, key)).result).toEqual(ended.result);
    await expectErr(links(w).end(contactId, { linkId }, randomUUID()), "NotFound");
    expect([await statuses(replyId), await links(w).get(contactId)]).toEqual([["revoked"], { link: null }]);
    for (const again of [false, true]) {
      if (again) await link(w, contactId);
      await expectErr(requestSend(w, replyId), "Conflict", GONE);
      await expectErr(s(w).approveReply(replyId, {}, randomUUID()), "Conflict", GONE);
    }
    expect([await statuses(replyId), await sends(replyId)]).toEqual([["revoked"], 0]);
  });

  it("offers an order question only while a store would be asked, whatever the store (C-45)", async () => {
    const { w, contactId } = await setUp(), offer = async (o: Switches = {}) => (await s(w, o).orderRepliesOffer({ contactId })).offered;
    expect([await offer(), await offer({ orderReplies: false }), await offer({ orderReplyLinks: false }), await offer({ oauthToolkits: ["etsy"] })])
      .toEqual([true, false, false, false]);
    env.setNow("2027-12-01T09:00:00.000Z"); expect(await offer()).toBe(false);
    env.setNow(NOW); expect(await offer()).toBe(true);
    const etsy = await business(), theirs = await customer(etsy), ask = async (o: Switches = {}) => (await s(etsy, o).orderRepliesOffer({ contactId: theirs })).offered;
    expect(await ask()).toBe(false);
    const id = await connect(etsy, "etsy");
    expect([await ask(), await ask({ oauthToolkits: ["faire"] })]).toEqual([true, false]);
    await disconnect(etsy, id);
    expect(await ask()).toBe(false);
  });

  it("is refused once the link has expired, although its proposal is open", async () => {
    const { w, contactId } = await setUp(); env.setNow("2027-12-01T08:59:00.000Z");
    const { replyId, approvalId } = (await draft(w, contactId)).result; env.setNow("2027-12-01T09:00:00.000Z");
    await expectErr(s(w).approveReply(replyId, {}, randomUUID()), "Conflict", GONE);
    await expectErr(s(w).approveApproval(approvalId, {}, randomUUID()), "Conflict", GONE);
    expect(await sends(replyId)).toBe(0);
  });

  it("is refused from the moment its connection is being disconnected, but not while Faire only needs connecting again", async () => {
    for (const [status, sent] of [["disconnecting", 0], ["reauthorize", 1]] as const) {
      const { w, connectionId, contactId } = await setUp(), { replyId } = (await draft(w, contactId)).result;
      await env.rows("UPDATE connections SET status=$2, reauthorize_reason=$3 WHERE id=$1", [connectionId, status, sent ? "auth_error" : null]);
      const approved = s(w).approveReply(replyId, {}, randomUUID());
      if (sent) await approved; else await expectErr(approved, "Conflict", GONE);
      expect(await sends(replyId), status).toBe(sent);
    }
  });

  it("is not sent from the queue once the link has expired or its connection is being disconnected", async () => {
    for (const [why, sent] of [["live", 1], ["expired", 0], ["disconnecting", 0]] as const) {
      env.setNow(NOW);
      const { w, connectionId, contactId } = await setUp(), provider = createFakeProvider({ clock: env.clock });
      if (why === "expired") env.setNow("2027-12-01T08:59:00.000Z");
      const { replyId } = (await draft(w, contactId)).result;
      await s(w).approveReply(replyId, {}, randomUUID());
      if (why === "disconnecting") await env.rows("UPDATE connections SET status='disconnecting' WHERE id=$1", [connectionId]);
      env.advance(120_000);
      await makeDeliveryWorker(env, provider, { settle: true, report: () => undefined }).runOnce();
      expect(provider.calls.filter((c) => c.tenantId === w.tenantId).length, why).toBe(sent);
      expect(await env.one("SELECT status, final_reason FROM message_deliveries WHERE message_id=$1", [replyId]), why)
        .toMatchObject(sent ? { status: "sent" } : { status: "blocked", final_reason: "approval_revoked" });
    }
  });

  it("leaves no open proposal when a request and the end of the link meet", async () => {
    for (let i = 0; i < 6; i += 1) {
      const { w, contactId } = await setUp(), { replyId, approvalId } = (await draft(w, contactId)).result;
      await s(w).revokeApproval(approvalId, {}, randomUUID());
      const linkId = (await links(w).get(contactId)).link!.id;
      const [asked, ended] = await Promise.allSettled([requestSend(w, replyId), links(w).end(contactId, { linkId }, randomUUID())]);
      expect(ended.status).toBe("fulfilled");
      if (asked.status === "rejected") expect(asked.reason).toMatchObject({ details: GONE });
      expect(new Set(await statuses(replyId))).toEqual(new Set(["revoked"]));
    }
  });

  it("ends only the link that was named, never a newer one or another customer's", async () => {
    const { w, contactId } = await setUp(), bob = await customer(w, "bob@example.com"), first = (await links(w).get(contactId)).link!.id;
    await endLink(w, contactId); await link(w, contactId); await link(w, bob, { email: "bob@example.com" });
    const { replyId } = (await draft(w, contactId)).result, theirs = (await links(w).get(bob)).link!.id;
    for (const linkId of [first, theirs]) await expectErr(links(w).end(contactId, { linkId }, randomUUID()), "NotFound");
    await expectErr(links(w).end(contactId, {}, randomUUID()), "ValidationFailed");
    expect([(await links(w).get(contactId)).link?.status, (await links(w).get(bob)).link?.status, await statuses(replyId)]).toEqual(["active", "active", ["pending"]]);
  });

  it("can be ended on a plan that is read-only, but not made", async () => {
    const { w, contactId } = await setUp(), bob = await customer(w, "bob@example.com");
    await env.rows(`INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) VALUES ($1,'studio','month','canceled',$2,$2,$2)
      ON CONFLICT (tenant_id) DO UPDATE SET status='canceled', read_only_after=$2`, [w.tenantId, env.clock.now()]);
    const calls = fake.calls.length;
    for (const refused of [() => link(w, bob, { email: "bob@example.com" }), () => links(w).preview(bob, { orderNumber: "ABC123" })])
      await expectErr(refused(), "Conflict", { reason: "plan_read_only" });
    expect(fake.calls.length).toBe(calls);
    await endLink(w, contactId);
    expect(await linkRows(contactId)).toMatchObject([{ end_reason: "unlinked", buyer_id: null }]);
  });
});

describe("erasing Faire orders and links (C-34)", () => {
  const LEFT = /1Z999|#ABC123|bo_abc123|r_77|Corner Shop/;
  it("takes both with the connection, and only this business's", async () => {
    const mine = await setUp(), theirs = await setUp();
    await endLink(mine.w, mine.contactId, "end-r_77"); await link(mine.w, mine.contactId, {}, "link:r_77:#ABC123");
    await draft(mine.w, mine.contactId); const kept = (await draft(theirs.w, theirs.contactId)).result;
    await disconnect(mine.w, mine.connectionId);
    expect(await linkRows(mine.contactId)).toMatchObject(["unlinked", "disconnected"].map((end_reason) => (
      { buyer_id: null, buyer_name: null, contact_email: null, end_reason })));
    expect(await everywhere(mine.w.tenantId)).not.toMatch(LEFT);
    expect([await bodyOf(kept.replyId), (await links(theirs.w).get(theirs.contactId)).link?.status]).toEqual([expect.stringContaining(TRACK), "active"]);
  });

  it("erases one buyer: by number the replies, by address the link too, and a lookup in flight then drafts nothing", async () => {
    const { w, contactId } = await setUp(), other = await setUp();
    const erase = (c: { orderIds: string[]; email: string | null }) => env.service((tx) => eraseStoreBuyer(tx, w.tenantId, "faire", c, env.clock.now()));
    await draft(w, contactId);
    expect(await erase({ orderIds: ["bo_abc123"], email: null })).toEqual({ replies: 1, shops: 1, links: 0 });
    await endLink(w, contactId); await link(w, contactId, {}, `link-r_77-#ABC123-${ANN}`);
    await draft(w, contactId);
    env.advance(1000);
    expect(await erase({ orderIds: [], email: ANN })).toEqual({ replies: 1, shops: 1, links: 1 });
    expect(await everywhere(w.tenantId)).not.toMatch(LEFT);
    expect((await links(other.w).get(other.contactId)).link?.status).toBe("active");
    await link(w, contactId); let once = true;
    fake.gate = async (step) => { if (step === "read" && once) { once = false; env.advance(1000); await erase({ orderIds: ["bo_abc123"], email: null }); } };
    await expectErr(draft(w, contactId), "Conflict", CHANGED);
    expect(once).toBe(false);
  });

  it("makes no link from an answer that an erasure overtook", async () => {
    const { w, contactId } = await setUp(false); let once = true;
    fake.gate = async (step) => { if (step === "read" && once) { once = false; env.advance(1000);
      await env.service((tx) => eraseStoreBuyer(tx, w.tenantId, "faire", { orderIds: [], email: ANN }, env.clock.now())); } };
    await expectErr(link(w, contactId), "Conflict", CHANGED);
    expect([once, await linkRows(contactId), reads(SHOP)]).toEqual([false, [], 1]);
  });
});
