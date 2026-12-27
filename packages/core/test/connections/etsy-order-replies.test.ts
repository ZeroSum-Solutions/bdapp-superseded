// Order replies from Etsy (connections.md C-31, C-34, C-43): real drafts, real worker, a fake Etsy. Synthetic buyers.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OrderLookupAnswer, OrderStatus } from "@zs/contracts";
import {
  browserBindingFor, createConnectionsCallback, createConnectionsSession, createLocalConnectorPort, createOauthWorker, eraseStoreBuyer, oneAnswer,
  type ConnectionsWorkerReport, type EdgeDependencies, type ShopifyPort,
} from "../../src/index.js";
import { parseSealKeys } from "../../src/shopify/seal.js";
import { createTestEnv, expectErr, type TestEnv } from "../kit.js";
import { FakeComposio } from "./fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "./fake-oauth.js";
import { CALLBACK_URL, NATIVE_TIER_STUB, makeWorker, type TestClock } from "./harness.js";

const RECEIPT = "/v3/application/shops/77/receipts/4001", SHOP = "/v3/application/shops/77", STATE = `conn-state-${"e".repeat(32)}`;
const KEYS = parseSealKeys({ current: randomBytes(32).toString("base64"), currentId: "k1" });
interface Who { tenantId: string; userId: string; memberId: string }
let env: TestEnv, fake: FakeOauth, reports: ConnectionsWorkerReport[], worker: ReturnType<typeof makeWorker>, seq = 0;
let shopify: OrderLookupAnswer, charged: number, asked: string[], shopifyGate: (() => Promise<void>) | null = null;

const build = (orderReplies: boolean | undefined = true) => {
  const { clock } = env, report = (e: ConnectionsWorkerReport) => { reports.push(e); };
  const oauth = createOauthWorker({ service: (w) => env.service(w), newId: randomUUID, clock, sleep: async () => undefined, fetch: fake.fetch, report,
    config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL } });
  return makeWorker(env.database, new FakeComposio(), clock as TestClock, {}, reports, NATIVE_TIER_STUB, oauth, orderReplies);
};
const connections = (o: { shop?: boolean; etsy?: boolean } = {}): NonNullable<EdgeDependencies["connections"]> => ({
  orderReplies: true, connector: createLocalConnectorPort(worker), stateSecrets: { current: STATE },
  limiter: { take: async () => { charged += 1; return { ok: true }; } }, oauthToolkits: o.etsy === false ? [] : ["etsy"],
  ...(o.shop ? { shopify: { orderLookup: async () => { asked.push("shopify"); await shopifyGate?.(); return shopify; } } as unknown as ShopifyPort } : {}),
});
const s = (w: Who, o = {}) => env.session(w.tenantId, w.userId, { connections: connections(o) });
const business = async (): Promise<Who> => {
  const { tenantId } = await env.freshTenant(), m = await env.addMember(tenantId, "owner");
  await env.credit(tenantId, 1000);
  return { tenantId, userId: m.userId, memberId: m.memberId };
};
const connect = async (w: Who) => {
  const deps = env.deps({ connections: connections() }), as = createConnectionsSession(deps, { tenantId: w.tenantId, actorId: w.userId });
  const key = randomBytes(32).toString("base64url"), begun = await as.start("etsy", { browserBinding: browserBindingFor(key) });
  const out = await createConnectionsCallback(deps).callback({ attempt: begun.attempt, browserKey: key, ...fake.consent(begun.authorizeUrl) });
  if (out.kind !== "confirm") throw new Error(`expected confirm, got ${JSON.stringify(out)}`);
  const { grantId } = await as.pending(out.grant);
  return (await as.confirm(out.grant, { grantId })).id;
};
const disconnect = (w: Who, id: string) =>
  createConnectionsSession(env.deps({ connections: connections() }), { tenantId: w.tenantId, actorId: w.userId }).disconnect(id, randomUUID());
const shopifyRow = async (w: Who, status = "active") => {
  const id = randomUUID();
  await env.rows(`INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,reauthorize_reason,connected_by,
      last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Test store',$5::connection_status,
      CASE WHEN $5='reauthorize' THEN 'auth_error'::connection_reauthorize_reason END,$6,$7,$7,$7)`,
  [w.tenantId, id, `gid://shopify/Shop/${seq += 1}`, `store-${seq}.myshopify.com`, status, w.memberId, env.clock.now()]);
  return id;
};
const customer = async (w: Who, email = BUYER.email) => (await s(w).upsertContact({ displayName: "Guest", email }, randomUUID())).result.contact.id;
const draft = (w: Who, contactId: string, orderNumber = "#4001", o = {}) => s(w, o).draftOrderReply({ contactId, orderNumber }, randomUUID());
const bodyOf = async (id: string) => (await env.one<{ body: string }>("SELECT body FROM inbox_replies WHERE id=$1", [id])).body;
const receipt = (over: Record<string, unknown>) => { fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), ...over }; };
const ask = (w: Who, orderNumber = "4001", replyEmail = BUYER.email) =>
  worker.orderLookup({ tenantId: w.tenantId, toolkit: "etsy", orderNumber, replyEmail });
const rowOf = (id: string) => env.one<{ status: string; reauthorize_reason: string | null }>("SELECT status, reauthorize_reason FROM connections WHERE id=$1", [id]);
/** Everything about one tenant that a leak could be in. */
const everywhere = async (tenantId: string) => {
  // The service role cannot read every table; the owner of the test database can.
  const pool = env.database.pool, tables = (await pool.query<{ t: string }>(`SELECT c.relname AS t FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND a.attname='tenant_id' AND NOT a.attisdropped`)).rows;
  expect(tables.length).toBeGreaterThan(20);
  let all = "";
  for (const { t } of tables) all += JSON.stringify((await pool.query(`SELECT to_jsonb(x) AS r FROM public."${t}" x WHERE tenant_id=$1`, [tenantId])).rows);
  return all;
};

beforeAll(async () => { env = await createTestEnv("2026-12-01T09:00:00.000Z"); }, 120_000);
afterAll(async () => { await env?.close(); });
beforeEach(() => {
  env.setNow("2026-12-01T09:00:00.000Z"); fake = new FakeOauth(); reports = []; worker = build(); shopify = { outcome: "not_matched" }; charged = 0; asked = []; shopifyGate = null;
});

describe("who an Etsy order is told to (C-31, C-43)", () => {
  it("drafts for the buyer's own address, with one read of the receipt", async () => {
    const w = await business(), id = await connect(w), contactId = await customer(w, "Ada@Example.com"), before = fake.count("read"); charged = 0;
    const { result } = await draft(w, contactId);
    expect(result).toMatchObject({ matched: true, connectionId: id, orderId: "4001" });
    const body = await bodyOf(result.replyId);
    expect(body).toContain("#4001");
    expect(body).toContain("tracking number 9400100");
    for (const hidden of [BUYER.name, BUYER.street, BUYER.message]) expect(body).not.toContain(hidden);
    expect([fake.count("read") - before, charged, fake.calls.at(-1)!.url.pathname]).toEqual([1, 1, RECEIPT]);
  });

  it("discloses nothing on a mismatch: not in the answer, the log or any table, and words it as an order that is not there", async () => {
    const w = await business(); await connect(w);
    const contactId = await customer(w, "mallory@example.com");
    reports.length = 0;
    const wrong = (await draft(w, contactId)).result, absent = (await draft(w, contactId, "4002")).result;
    expect([wrong, absent]).toMatchObject(Array(2).fill({ matched: false, connectionId: null, orderId: null }));
    expect(await bodyOf(wrong.replyId)).toBe(await bodyOf(absent.replyId));
    const all = `${await everywhere(w.tenantId)}${JSON.stringify(reports)}`;
    for (const secret of [BUYER.email, BUYER.name, BUYER.street, BUYER.message, "9400100", "Enamel mug"]) expect(all).not.toContain(secret);
    // The log cannot tell the two apart either.
    expect(reports).toMatchObject(Array(2).fill({ kind: "order_lookup", code: "answered", toolkit: "etsy" }));
    expect(reports[1]).toEqual({ ...reports[0], ms: (reports[1] as { ms: number }).ms });
  });

  it("does not call a hidden address a mismatch, and never guesses from an answer it cannot use", async () => {
    const w = await business(), contactId = await customer(w); await connect(w);
    receipt({ buyer_email: null });
    await expectErr(draft(w, contactId), "Conflict", { reason: "order_access_denied" });
    for (const over of [{ buyer_email: undefined }, { buyer_email: 7 }, { receipt_id: 4009 }, { created_timestamp: null }]) {
      fake = new FakeOauth(); worker = build();
      const fresh = await business(); await connect(fresh);
      receipt(over);
      expect(await ask(fresh), JSON.stringify(over)).toEqual({ outcome: "unavailable" });
    }
  });

  it("says no match for an unknown order only when the shop itself still answers", async () => {
    const w = await business(); await connect(w);
    expect(await ask(w, "4002")).toEqual({ outcome: "not_matched" });
    fake.reads[SHOP] = { shop_id: 78 };
    expect(await ask(w, "4002")).toEqual({ outcome: "unavailable" });
    delete fake.reads[SHOP]; reports.length = 0;
    expect(await ask(w, "4002")).toEqual({ outcome: "unavailable" });
    // Only the shop's own 404 is a failed call.
    expect(reports.filter((r) => r.kind === "oauth_call_failed")).toMatchObject([{ status: 404, step: "read" }]);
  });

  it("reads nothing for a number that Etsy cannot have, when switched off, or for another business", async () => {
    const w = await business(), other = await business(); await connect(w);
    const before = fake.calls.length;
    for (const n of ["A-77", "0123", "1".repeat(21)]) expect(await ask(w, n)).toEqual({ outcome: "not_matched" });
    expect(await ask(other)).toEqual({ outcome: "not_connected" });
    for (const off of [false, undefined]) { worker = makeOff(off); expect(await ask(w)).toEqual({ outcome: "off" }); }
    expect(fake.calls.length).toBe(before);
  });
  const makeOff = (v: boolean | undefined) => (v === undefined ? makeWorker(env.database, new FakeComposio(), env.clock as TestClock) : build(v));

  it("tells a refused token, a refusal, a limit and an outage apart, and only a refused token asks for a reconnect", async () => {
    const w = await business(), id = await connect(w);
    for (const [status, outcome] of [[403, "permission_denied"], [429, "rate_limited"], [500, "unavailable"]] as const) {
      fake.clearOverrides(); fake.override({ step: "read", status, times: 9 });
      expect(await ask(w), String(status)).toEqual({ outcome });
      expect((await rowOf(id)).status).toBe("active");
    }
    fake.clearOverrides(); fake.expireAccess();
    expect(await ask(w)).toMatchObject({ outcome: "matched" }); // One refresh, then the order.
    fake.override({ step: "read", status: 401, times: 9 });
    expect(await ask(w)).toEqual({ outcome: "needs_reconnect" });
    expect(await rowOf(id)).toEqual({ status: "reauthorize", reauthorize_reason: "auth_error" });
    const before = fake.calls.length;
    for (const n of ["4001", "A-77"]) expect([await ask(w, n), fake.calls.length]).toEqual([{ outcome: "needs_reconnect" }, before]);
  });

  it("still drafts when the lookup had to renew the tokens", async () => {
    const w = await business(); await connect(w);
    const contactId = await customer(w);
    env.advance(3_600_000);
    expect((await draft(w, contactId)).result.matched).toBe(true);
    expect(fake.count("refresh")).toBe(1);
  });

  it("drops the order when the shop is disconnected while Etsy answers", async () => {
    const w = await business(), id = await connect(w), contactId = await customer(w);
    let once = true;
    fake.gate = async (step) => { if (step === "read" && once) { once = false; await disconnect(w, id); } };
    await expectErr(draft(w, contactId), "Conflict", { reason: "store_not_connected" });
    expect(await env.count("SELECT 1 FROM inbox_replies WHERE tenant_id=$1", [w.tenantId])).toBe(0);
  });
});

describe("the order in our words (C-43)", () => {
  it("maps progress and shipments, and makes up nothing", async () => {
    const w = await business(); await connect(w);
    const look = async (over: Record<string, unknown>) => {
      receipt({ status: "Paid", is_shipped: false, transactions: [{ is_digital: false }], shipments: [], ...over });
      const a = await ask(w);
      if (a.outcome !== "matched") throw new Error(a.outcome);
      return a.order;
    };
    const sent = { carrier_name: "usps", tracking_code: "94", shipment_notification_timestamp: 1_793_885_000 };
    const digital = [{ is_digital: true }], mixed = [{ is_digital: true }, { is_digital: false }];
    for (const [over, progress] of [
      [{}, "not_shipped"], [{ transactions: mixed }, "not_shipped"], [{ transactions: digital }, "no_shipping_needed"], [{ is_shipped: true }, "shipped"],
      [{ shipments: [sent] }, "unknown"], [{ transactions: digital, shipments: [sent] }, "unknown"], [{ status: "Fully Refunded" }, "unknown"],
      [{ transactions: [] }, "unknown"], [{ transactions: [{}] }, "unknown"], [{ is_shipped: null }, "unknown"],
    ] as const) expect((await look(over)).progress, JSON.stringify(over)).toBe(progress);
    expect([(await look({ status: "Canceled" })).cancelled, (await look({})).cancelled]).toEqual([true, false]);
    expect((await look({ shipments: [sent, { carrier_name: null, tracking_code: null, shipment_notification_timestamp: null },
      { ...sent, tracking_code: "x".repeat(5000) }] })).shipments).toEqual([
      { status: "shipped", parcels: [{ carrier: "usps", trackingNumber: "94", trackingUrl: null }] }, { status: "unknown", parcels: [] },
      { status: "shipped", parcels: [{ carrier: "usps", trackingNumber: null, trackingUrl: null }] }]);
    const many = await look({ shipments: Array(11).fill(sent) });
    expect([many.shipments.length, many.truncated, (await look({})).truncated]).toEqual([10, true, false]);
  });
});

describe("more than one store (C-43)", () => {
  const order: OrderStatus = { name: "#4001", placedAt: "2026-11-20T03:00:00.000Z", cancelled: false, progress: "shipped", shipments: [], truncated: false };
  it("asks both at the same moment", async () => {
    const w = await business(); await connect(w); await shopifyRow(w);
    const contactId = await customer(w);
    // Each store answers only once the other was asked too; one after the other would never end.
    let etsyAsked!: () => void, shopifyAsked!: () => void;
    const etsy = new Promise<void>((r) => { etsyAsked = r; }), shop = new Promise<void>((r) => { shopifyAsked = r; });
    fake.gate = async (step) => { if (step === "read") { etsyAsked(); await shop; } };
    shopifyGate = async () => { shopifyAsked(); await etsy; };
    expect((await draft(w, contactId, "4001", { shop: true })).result.matched).toBe(true);
  }, 10_000);

  it("asks both for one charge; one match wins over the other store's failure", async () => {
    const w = await business(), id = await connect(w), contactId = await customer(w); await shopifyRow(w);
    for (const outcome of ["not_matched", "unavailable", "needs_reconnect"] as const) {
      [shopify, charged, asked] = [{ outcome }, 0, []];
      expect((await draft(w, contactId, "4001", { shop: true })).result, outcome).toMatchObject({ matched: true, connectionId: id });
      expect([charged, asked]).toEqual([1, ["shopify"]]);
    }
  });

  it("does not say no match while a store could not be read, and takes two matches for none", async () => {
    const w = await business(), etsyId = await connect(w);
    const contactId = await customer(w), connectionId = await shopifyRow(w);
    shopify = { outcome: "needs_reconnect" };
    await expectErr(draft(w, contactId, "4002", { shop: true }), "Conflict", { reason: "store_needs_reconnect" });
    shopify = { outcome: "matched", connectionId, orderId: "88", order };
    expect((await draft(w, contactId, "4001", { shop: true })).result).toMatchObject({ matched: false, connectionId: null });
    // Etsy is down, and Shopify has it.
    fake.override({ step: "read", status: 500, times: 9 });
    expect((await draft(w, contactId, "4001", { shop: true })).result).toMatchObject({ matched: true, connectionId, orderId: "88" });
    // Etsy waits for a new sign-in, Shopify has no such order, and the number is not one Etsy gives out.
    await env.rows("UPDATE connections SET status='reauthorize', reauthorize_reason='auth_error' WHERE id=$1", [etsyId]);
    shopify = { outcome: "not_matched" };
    await expectErr(draft(w, contactId, "#AB-1", { shop: true }), "Conflict", { reason: "store_needs_reconnect" });
  });

  it("asks only stores that are connected and offered, and charges nothing when there is none", async () => {
    const w = await business(), contactId = await customer(w);
    await expectErr(draft(w, contactId, "4001", { shop: true }), "Conflict", { reason: "store_not_connected" });
    expect([charged, asked]).toEqual([0, []]);
    await connect(w);
    expect((await draft(w, contactId, "4001", { shop: true })).result.matched).toBe(true);
    expect(asked).toEqual([]);
    await expectErr(draft(w, contactId, "4001", { shop: true, etsy: false }), "Conflict", { reason: "store_not_connected" });
    await expectErr(draft(w, contactId, "4001", { etsy: false }), "NotFound");
  });

  it("names the first failure of the list", () => {
    const told = (...o: string[]) => { try { return oneAnswer(o.map((outcome) => ({ outcome }) as OrderLookupAnswer)).outcome; } catch (e) {
      const x = e as { name: string; kind?: string; details?: { reason?: string } }; return x.details?.reason ?? x.kind ?? x.name; } };
    expect([told("not_matched", "not_matched"), told("not_connected", "unavailable"), told("busy", "rate_limited"), told("rate_limited", "permission_denied"),
      told("permission_denied", "needs_reconnect"), told("not_matched", "not_connected"), told()]).toEqual(
      ["not_matched", "unavailable", "rate_limited", "order_access_denied", "store_needs_reconnect", "store_not_connected", "store_not_connected"]);
  });
});

describe("erasing Etsy order replies (C-34)", () => {
  const proposal = (replyId: string) => env.one("SELECT status, revoke_note FROM approvals WHERE target_id=$1", [replyId]);
  it("erases what was drafted from a shop when it is disconnected, and only that shop's", async () => {
    const w = await business(), other = await business(), id = await connect(w); await connect(other);
    const mine = (await draft(w, await customer(w))).result, theirs = (await draft(other, await customer(other))).result;
    await disconnect(w, id);
    expect((await rowOf(id)).status).toBe("disconnected");
    expect(await proposal(mine.replyId)).toEqual({ status: "revoked", revoke_note: "The shop was disconnected" });
    expect(await everywhere(w.tenantId)).not.toMatch(/9400100|#4001|"4001"/); // Not a bare 4001: a random id can hold one.
    expect([await bodyOf(theirs.replyId), (await proposal(theirs.replyId)).status]).toEqual([expect.stringContaining("9400100"), "pending"]);
  });

  it("keeps the replies while the shop is still being disconnected", async () => {
    const w = await business(), id = await connect(w), { replyId } = (await draft(w, await customer(w))).result;
    fake.override({ step: "revoke", status: 503, times: 1 });
    await disconnect(w, id);
    expect([(await rowOf(id)).status, await bodyOf(replyId)]).toEqual(["disconnecting", expect.stringContaining("9400100")]);
    await worker.pass();
    expect([(await rowOf(id)).status, await bodyOf(replyId)]).toEqual(["disconnected", expect.not.stringContaining("9400100")]);
  });

  it("erases one buyer by address or number, in one tenant, and a lookup in flight then drafts nothing", async () => {
    const w = await business(), other = await business(), id = await connect(w); await connect(other);
    const contactId = await customer(w), erase = (t: string, c: { orderIds: string[]; email: string | null }) =>
      env.service((tx) => eraseStoreBuyer(tx, t, "etsy", c, env.clock.now()));
    const one = (await draft(w, contactId)).result, theirs = (await draft(other, await customer(other))).result;
    expect(await erase(w.tenantId, { orderIds: ["9"], email: "someone@example.com" })).toEqual({ replies: 0, shops: 1, links: 0 });
    expect(await erase(w.tenantId, { orderIds: [], email: BUYER.email })).toEqual({ replies: 1, shops: 1, links: 0 });
    expect(await proposal(one.replyId)).toEqual({ status: "revoked", revoke_note: "The buyer asked us to erase this order" });
    const two = (await draft(w, contactId)).result;
    expect(await erase(w.tenantId, { orderIds: ["4001"], email: null })).toEqual({ replies: 1, shops: 1, links: 0 });
    expect(await bodyOf(two.replyId)).not.toContain("9400100");
    expect(await bodyOf(theirs.replyId)).toContain("9400100");
    // Whatever else writes to the connection afterwards, in the same instant, must not set the mark back.
    for (const after of [async () => undefined, async () => {
      fake.override({ step: "read", status: 403, times: 1 });
      await worker.run({ tenantId: w.tenantId, connectionId: id, tool: "etsy_list_orders", arguments: {} });
    }]) {
      let once = true;
      // The mark stands at exactly this instant when the lookup begins, so a plain write of the clock would bring it back.
      env.advance(1000); await erase(w.tenantId, { orderIds: [], email: BUYER.email });
      fake.gate = async (step) => { if (step === "read" && once) { once = false; await erase(w.tenantId, { orderIds: [], email: BUYER.email }); await after(); } };
      await expectErr(draft(w, contactId), "Conflict", { reason: "concurrent_update" });
      expect(once).toBe(false);
    }
  });
});
