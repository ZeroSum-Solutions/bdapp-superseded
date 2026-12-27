// One-time order codes (connections.md C-46): the real action, a real worker, a fake Etsy and a fake mail service. Synthetic buyers.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OrderCodeSendAnswer, OrderLookupAnswer, OrderStatus } from "@zs/contracts";
import {
  browserBindingFor, createConnectionsCallback, createConnectionsSession, createLocalConnectorPort, createOauthWorker, createOrderCodes,
  type CodeMail, type ConnectionsWorkerReport, type EdgeDependencies, type ProviderSendOutcome, type ShopifyPort,
} from "../../src/index.js";
import { createCodeMailer, orderCodeMail } from "../../src/connections/order-codes-worker.js";
import { parseSealKeys } from "../../src/shopify/seal.js";
import { createTestEnv, expectErr, type TestEnv } from "../kit.js";
import { FakeComposio } from "./fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "./fake-oauth.js";
import { CALLBACK_URL, NATIVE_TIER_STUB, makeWorker, type TestClock } from "./harness.js";

const RECEIPT = "/v3/application/shops/77/receipts/4001", STATE = `conn-state-${"e".repeat(32)}`, WRITES_FROM = "ada.work@example.com";
const KEYS = parseSealKeys({ current: randomBytes(32).toString("base64"), currentId: "k1" }), CODE_KEY = randomBytes(32);
const MINUTE = 60_000, DAY = 86_400_000;
interface Who { tenantId: string; userId: string; memberId: string }
let env: TestEnv, fake: FakeOauth, reports: ConnectionsWorkerReport[], worker: ReturnType<typeof makeWorker>, seq = 0;
let mails: CodeMail[], mailAnswer: ProviderSendOutcome, charged: number, shopifySend: OrderCodeSendAnswer, shopifyCheck: OrderLookupAnswer;

const build = (o: { codes?: boolean; replies?: boolean; key?: Uint8Array } = {}) => {
  const { clock } = env, report = (e: ConnectionsWorkerReport) => { reports.push(e); };
  const oauth = createOauthWorker({ service: (w) => env.service(w), newId: randomUUID, clock, sleep: async () => undefined, fetch: fake.fetch, report,
    config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL } });
  const codes = createOrderCodes({ service: (w) => env.service(w), clock, key: o.key ?? CODE_KEY, report, mail: async (m) => { mails.push(m); return mailAnswer; } });
  return makeWorker(env.database, new FakeComposio(), clock as TestClock, {}, reports, NATIVE_TIER_STUB, oauth, o.replies ?? true, undefined, o.codes === false ? undefined : codes);
};
const connections = (o: { shop?: boolean; codes?: boolean } = {}): NonNullable<EdgeDependencies["connections"]> => ({
  orderReplies: true, orderReplyCodes: o.codes !== false, connector: createLocalConnectorPort(worker), stateSecrets: { current: STATE },
  limiter: { take: async () => { charged += 1; return { ok: true }; } }, oauthToolkits: ["etsy"],
  ...(o.shop ? { shopify: { orderCodeSend: async () => shopifySend, orderCodeCheck: async () => shopifyCheck, orderLookup: async () => ({ outcome: "not_matched" }) } as unknown as ShopifyPort } : {}),
});
type Opts = Parameters<typeof connections>[0];
const s = (w: Who, o: Opts = {}, userId = w.userId) => env.session(w.tenantId, userId, { connections: connections(o) });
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
const shopifyRow = async (w: Who) => {
  const id = randomUUID();
  await env.rows(`INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,last_checked_at,created_at,updated_at)
    VALUES ($1,$2,'native','shopify',$3,$4,'Test store','active',$5,$6,$6,$6)`, [w.tenantId, id, `gid://shopify/Shop/${seq += 1}`, `store-${seq}.myshopify.com`, w.memberId, env.clock.now()]);
  return id;
};
const customer = async (w: Who, email = WRITES_FROM) => (await s(w).upsertContact({ displayName: "Guest", email }, randomUUID())).result.contact.id;
/** A business with an Etsy shop and a customer who writes from another address than the buyer's. */
const setUp = async (email?: string) => { const w = await business(), connectionId = await connect(w), contactId = await customer(w, email); charged = 0; reports.length = 0; return { w, connectionId, contactId }; };
const send = (w: Who, contactId: string, orderNumber = "#4001", key: string = randomUUID(), o: Opts = {}) => s(w, o).sendOrderCode({ contactId, orderNumber }, key);
const codeIn = (m: CodeMail | undefined) => /code: (\d{4} \d{4})/.exec(m!.text)![1]!;
const draft = (w: Who, contactId: string, codeId: string, code: string, orderNumber = "4001", key: string = randomUUID(), o: Opts = {}) =>
  s(w, o).draftOrderReply({ contactId, orderNumber, codeId, code }, key);
const wrong = (code: string) => String((Number(code.replace(" ", "")) + 1) % 100_000_000).padStart(8, "0");
const UNCONFIRMED = { reason: "code_not_confirmed" };
const attempts = async (id: string) => (await env.one<{ attempts: number }>("SELECT attempts FROM order_codes WHERE id=$1", [id])).attempts;
const drafts = (w: Who) => env.count("SELECT 1 FROM inbox_replies WHERE tenant_id=$1", [w.tenantId]);
const everywhere = async (tenantId: string) => {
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
  env.setNow("2026-12-01T09:00:00.000Z"); fake = new FakeOauth(); reports = []; mails = []; charged = 0; worker = build();
  mailAnswer = { status: "accepted", providerMessageId: "m1" } as ProviderSendOutcome; shopifySend = { outcome: "done" }; shopifyCheck = { outcome: "not_matched" };
});

describe("sending a code (C-46)", () => {
  it("mails the order's own address, never the one that asked, and says nothing about the order", async () => {
    const { w, connectionId, contactId } = await setUp(), out = await send(w, contactId);
    expect(out.result).toEqual({ codeId: expect.any(String), expiresAt: "2026-12-02T09:00:00.000Z" });
    expect(mails).toHaveLength(1);
    const mail = mails[0]!, code = codeIn(mail);
    expect([mail.to, mail.idempotencyKey, charged]).toEqual([BUYER.email, `${out.result.codeId}-${connectionId}`, 1]);
    expect(`${mail.subject}${mail.text}`.replace(code, "")).not.toMatch(/4001|Enamel|9400100|Ada|ada\.work/);
    // Neither the code nor the buyer's address is in the answer, a report or any table.
    const all = `${await everywhere(w.tenantId)}${JSON.stringify([out, reports])}`;
    for (const secret of [BUYER.email, code, code.replace(" ", "")]) expect(all).not.toContain(secret);
  });

  it("answers alike when there is nothing to send, and sends nothing", async () => {
    const { w, contactId } = await setUp(), own = await customer(w, BUYER.email);
    const shape = { result: { codeId: expect.any(String), expiresAt: "2026-12-02T09:00:00.000Z" } };
    expect(await send(w, contactId, "4002")).toMatchObject(shape); // No such order.
    expect(await send(w, own)).toMatchObject(shape); // The order's own address: C-31 already answers.
    expect(mails).toEqual([]);
    await env.service((tx) => tx.query("INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'unsubscribe','link',$3)",
      [w.tenantId, BUYER.email, env.clock.now()]));
    expect(await send(w, contactId)).toMatchObject(shape);
    expect(mails).toEqual([]);
    expect(JSON.stringify(reports)).not.toContain("@");
  });

  it("reads an address as it is stored elsewhere: capitals do not get past the suppression list or the customer's own address", async () => {
    const { w, contactId } = await setUp(), own = await customer(w, BUYER.email);
    const placedBy = (buyer_email: string) => { fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), buyer_email }; };
    placedBy(` ${BUYER.email.toUpperCase()} `);
    await send(w, own);
    expect(mails).toEqual([]);
    const { result } = await send(w, contactId);
    expect(mails.map((m) => m.to)).toEqual([BUYER.email]);
    placedBy(BUYER.email);
    expect((await draft(w, contactId, result.codeId, codeIn(mails[0]))).result.matched).toBe(true);
    await env.service((tx) => tx.query("INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'unsubscribe','link',$3)",
      [w.tenantId, BUYER.email, env.clock.now()]));
    placedBy(BUYER.email.toUpperCase());
    env.advance(DAY + MINUTE); // Past the daily limit.
    await send(w, contactId);
    placedBy("no address");
    await send(w, contactId);
    expect(mails).toHaveLength(1);
  });

  it("does not tell a refused address, and tells a mail service that failed without naming anyone", async () => {
    const { w, contactId } = await setUp(), key = randomUUID();
    mailAnswer = { status: "rejected", code: "invalid_recipient" } as ProviderSendOutcome;
    await send(w, contactId, "4001");
    mailAnswer = { status: "uncertain", code: "timeout" } as ProviderSendOutcome;
    await expect(send(w, contactId, "4001", key)).rejects.toMatchObject({ name: "ConnectionsRefused", kind: "unavailable" });
    expect(reports.filter((r) => r.kind === "order_code_mail")).toMatchObject([{ code: "invalid_recipient" }, { code: "timeout" }]);
    expect(JSON.stringify(reports)).not.toContain("@");
    // The same key makes no second code: the same mail goes again, under the same key at the mail service.
    mailAnswer = { status: "accepted", providerMessageId: "m2" } as ProviderSendOutcome;
    const { result } = await send(w, contactId, "4001", key);
    expect([mails[2], mails.length]).toEqual([mails[1], 3]);
    expect(await env.count("SELECT 1 FROM order_codes WHERE tenant_id=$1", [w.tenantId])).toBe(2);
    expect((await draft(w, contactId, result.codeId, codeIn(mails[2]))).result.matched).toBe(true);
    await expectErr(send(w, contactId, "4002", key), "IdempotencyConflict");
  });

  it("does not mail again for a late retry", async () => {
    const { w, contactId } = await setUp(), key = randomUUID(), first = await send(w, contactId, "4001", key);
    env.advance(15 * MINUTE);
    expect((await send(w, contactId, "4001", key)).result).toEqual(first.result);
    // Neither does the worker, whoever asks it.
    expect(await worker.orderCodeSend({ tenantId: w.tenantId, codeId: first.result.codeId, toolkit: "etsy" })).toEqual({ outcome: "done" });
    expect(mails).toHaveLength(1);
  });

  it("sends nothing when the shop is disconnected or withholds the address, and says which", async () => {
    const { w, connectionId, contactId } = await setUp();
    fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), buyer_email: null };
    await expectErr(send(w, contactId), "Conflict", { reason: "order_access_denied" });
    fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), buyer_email: BUYER.email };
    let once = true;
    fake.gate = async (step) => { if (step === "read" && once) { once = false; await disconnect(w, connectionId); } };
    await expectErr(send(w, contactId), "Conflict", { reason: "store_not_connected" });
    expect([once, mails]).toEqual([false, []]);
  });

  it("is an owner's, for their own customer, and is off without its switch", async () => {
    const { w, contactId } = await setUp(), other = await business(), staff = await env.addMember(w.tenantId, "staff");
    await expectErr(s(w, {}, staff.userId).sendOrderCode({ contactId, orderNumber: "4001" }, randomUUID()), "TenantDenied");
    await expectErr(send(other, contactId), "TenantDenied");
    await expectErr(send(w, contactId, "4001", randomUUID(), { codes: false }), "NotFound");
    expect([charged, mails]).toEqual([0, []]);
    for (const off of [{ codes: false }, { replies: false }]) {
      worker = build(off);
      const ref = { tenantId: w.tenantId, codeId: randomUUID(), toolkit: "etsy" } as const;
      expect([await worker.orderCodeSend(ref), await worker.orderCodeCheck({ ...ref, code: "12345678" })]).toEqual(Array(2).fill({ outcome: "off" }));
    }
  });

  it("stops at 3 a day for one customer, 3 for one order and 20 for the business", async () => {
    const { w, contactId } = await setUp(), MANY = { reason: "too_many_codes" };
    for (let i = 0; i < 3; i += 1) await send(w, contactId, `500${i}`);
    await expectErr(send(w, contactId, "5009"), "Conflict", MANY);
    for (let i = 0; i < 3; i += 1) await send(w, await customer(w, `c${i}@example.com`), "#ab-1");
    await expectErr(send(w, await customer(w, "c9@example.com"), "AB-1"), "Conflict", MANY);
    for (let i = 0; i < 13; i += 1) await send(w, await customer(w, `d${i}@example.com`), `600${i}`);
    // Two at once for the last one.
    const [x, y] = [await customer(w, "e1@example.com"), await customer(w, "e2@example.com")];
    const both = await Promise.allSettled([send(w, x, "7001"), send(w, y, "7002")]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await env.count("SELECT 1 FROM order_codes WHERE tenant_id=$1", [w.tenantId])).toBe(20);
    env.advance(DAY);
    await send(w, contactId, "5009");
  });
});

describe("using a code (C-46)", () => {
  it("offers no older code for the same order once the newest one was used, and keeps one for another order", async () => {
    const { w, contactId } = await setUp(), step = async (n?: string) => { const r = await send(w, contactId, n); env.advance(1000); return r.result.codeId; };
    const open = async () => (await s(w).orderRepliesOffer({ contactId, include: "codes" }) as { codes?: { open: { codeId: string } | null } }).codes?.open?.codeId ?? null;
    const other = await step("9999"), older = await step(), newest = await step();
    expect(await open()).toBe(newest);
    await draft(w, contactId, newest, codeIn(mails.at(-1)));
    expect(older).not.toBe(newest);
    expect(await open()).toBe(other);
  });
  it("lets only one of two codes from the same moment stand", async () => {
    const { w, contactId } = await setUp();
    await send(w, contactId); const first = mails.length; await send(w, contactId);
    const open = async () => (await s(w).orderRepliesOffer({ contactId, include: "codes" }) as { codes?: { open: { codeId: string } | null } }).codes?.open?.codeId ?? null;
    const ids = (await env.rows<{ id: string }>("SELECT id FROM order_codes WHERE tenant_id=$1 ORDER BY id", [w.tenantId])).map((r) => r.id);
    expect(await open()).toBe(ids[1]);
    for (const mail of [mails[first - 1], mails[first]]) await draft(w, contactId, ids[1]!, codeIn(mail)).catch(() => undefined);
    expect(await open()).toBeNull();
  });
  it("drafts the order for the address that the customer writes from, through to the send", async () => {
    const { w, connectionId, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    const offer = async () => (await s(w).orderRepliesOffer({ contactId, include: "codes" })) as unknown;
    expect(await s(w).orderRepliesOffer({ contactId })).toEqual({ offered: true }); // An app that does not know codes.
    expect(await offer()).toEqual({ offered: true, codes: { open: { codeId, orderNumber: "4001", expiresAt: "2026-12-02T09:00:00.000Z" } } });
    const { result } = await draft(w, contactId, codeId, code);
    expect(result).toMatchObject({ matched: true, connectionId, orderId: "4001" });
    expect((await env.one<{ body: string }>("SELECT body FROM inbox_replies WHERE id=$1", [result.replyId])).body).toContain("9400100");
    expect(await offer()).toEqual({ offered: true, codes: { open: null } });
    const all = `${await everywhere(w.tenantId)}${JSON.stringify(reports)}`;
    for (const secret of [BUYER.email, code, code.replace(" ", "")]) expect(all).not.toContain(secret);
    await s(w).approveReply(result.replyId, {}, randomUUID());
    const sent = await env.rows<{ payload: Record<string, unknown> }>("SELECT payload FROM outbox WHERE event_type='message.send_requested' AND payload->>'messageId'=$1", [result.replyId]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain(WRITES_FROM);
    // Used once.
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
  });

  it("goes nowhere else once the customer has another address", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    const { result } = await draft(w, contactId, codeId, code);
    await env.setAddr(w.tenantId, contactId, "normalized_email", "mallory@example.com");
    await expectErr(s(w).approveReply(result.replyId, {}, randomUUID()), "Conflict", { reason: "order_reply_address" });
  });

  it("takes nothing but the right code: one answer, no draft and no word about the order", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    const other = await customer(w, "someone@example.com"), elsewhere = await setUp();
    for (const [why, ask] of Object.entries({
      "a wrong code": () => draft(w, contactId, codeId, wrong(code)), "another number": () => draft(w, contactId, codeId, code, "4002"),
      "another customer": () => draft(w, other, codeId, code), "a code that is not there": () => draft(w, contactId, randomUUID(), code),
      "another business": () => draft(elsewhere.w, elsewhere.contactId, codeId, code),
    })) await expectErr(ask(), "Conflict", UNCONFIRMED).catch((e: unknown) => { throw new Error(why, { cause: e }); });
    // A code for an order that does not exist can never be right.
    const none = (await send(w, contactId, "4002")).result.codeId;
    await expectErr(draft(w, contactId, none, code, "4002"), "Conflict", UNCONFIRMED);
    expect([await drafts(w), await attempts(codeId)]).toEqual([0, 1]);
    await env.setAddr(w.tenantId, contactId, "normalized_email", "mallory@example.com");
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
    await expectErr(s(w).draftOrderReply({ contactId, orderNumber: "4001", codeId }, randomUUID()), "ValidationFailed");
  });

  it("is wrong as soon as the order has another address, or the key is another one", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), buyer_email: "new@example.com" };
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
    fake.reads[RECEIPT] = { ...(fake.reads[RECEIPT] as object), buyer_email: BUYER.email };
    worker = build({ key: randomBytes(32) });
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
    worker = build();
    expect((await draft(w, contactId, codeId, code)).result.matched).toBe(true);
  });

  it("allows ten checks, however many come at once, and then not even the right code", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]), before = fake.count("read");
    const check = (c: string) => worker.orderCodeCheck({ tenantId: w.tenantId, codeId, code: c, toolkit: "etsy" });
    expect(await Promise.all(Array.from({ length: 14 }, () => check(wrong(code))))).toEqual(Array(14).fill({ outcome: "not_matched" }));
    expect([await attempts(codeId), fake.count("read") - before]).toEqual([10, 10]);
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
    expect(fake.count("read") - before).toBe(10);
  });

  it("ends after 24 hours, and the pass deletes its row", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    env.advance(DAY);
    await expectErr(draft(w, contactId, codeId, code), "Conflict", UNCONFIRMED);
    expect(await worker.orderCodeCheck({ tenantId: w.tenantId, codeId, code: code.replace(" ", ""), toolkit: "etsy" })).toEqual({ outcome: "not_matched" });
    env.advance(1);
    await worker.pass();
    expect(await env.count("SELECT 1 FROM order_codes WHERE id=$1", [codeId])).toBe(0);
  });

  it("lets one of two drafts at the same moment use it, and answers a repeated key with the first draft", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]), keys = [randomUUID(), randomUUID()];
    let waiting = 0, open!: () => void; const both = new Promise<void>((r) => { open = r; });
    fake.gate = async (step) => { if (step === "read") { waiting += 1; if (waiting === 2) open(); await both; } };
    const out = await Promise.allSettled(keys.map((k) => draft(w, contactId, codeId, code, "4001", k)));
    const won = out.findIndex((r) => r.status === "fulfilled"), lost = out[1 - won] as PromiseRejectedResult;
    expect([out.filter((r) => r.status === "fulfilled").length, (lost.reason as { details: unknown }).details, await drafts(w)])
      .toEqual([1, expect.objectContaining({ reason: "concurrent_update" }), 1]);
    const first = (out[won] as PromiseFulfilledResult<Awaited<ReturnType<typeof draft>>>).value;
    expect((await draft(w, contactId, codeId, code, "4001", keys[won])).result).toEqual(first.result);
    expect(waiting).toBe(2);
  });

  it("says that a store could not be read, not that the code is wrong", async () => {
    const { w, contactId } = await setUp(), { result: { codeId } } = await send(w, contactId), code = codeIn(mails[0]);
    fake.override({ step: "read", status: 403, times: 9 });
    await expectErr(draft(w, contactId, codeId, code), "Conflict", { reason: "order_access_denied" });
    fake.clearOverrides();
    expect((await draft(w, contactId, codeId, code)).result.matched).toBe(true);
    await expectErr(draft(w, contactId, codeId, code, "4001", randomUUID(), { codes: false }), "NotFound");
    expect(await s(w, { codes: false }).orderRepliesOffer({ contactId, include: "codes" })).toEqual({ offered: true });
  });

  it("asks every store: one that has the order is enough to use it, one that failed is told when sending", async () => {
    const { w, contactId } = await setUp(), connectionId = await shopifyRow(w), o = { shop: true };
    shopifySend = { outcome: "needs_reconnect" };
    await expectErr(send(w, contactId, "4001", randomUUID(), o), "Conflict", { reason: "store_needs_reconnect" });
    expect(mails).toHaveLength(1);
    shopifySend = { outcome: "done" };
    const { result: { codeId } } = await send(w, contactId, "4001", randomUUID(), o), order: OrderStatus =
      { name: "#4001", placedAt: "2026-11-20T03:00:00.000Z", cancelled: false, progress: "shipped", shipments: [], truncated: false };
    shopifyCheck = { outcome: "matched", connectionId, orderId: "88", order };
    expect((await draft(w, contactId, codeId, "0000 0000", "4001", randomUUID(), o)).result).toMatchObject({ matched: true, connectionId, orderId: "88" });
  });
});

describe("the mail (C-46)", () => {
  it("has the business's name on one line, the code, and its end in the business's own time", () => {
    const at = new Date("2026-12-02T09:00:00.000Z"), mail = orderCodeMail("01234567", "Halden\r\nBcc: x@example.com", at, "America/New_York");
    expect(mail.subject).toBe("Your code from Halden Bcc: x@example.com");
    expect(mail.text).toContain("this code: 0123 4567");
    expect(mail.text).toContain("December 2, 2026 at 4:00 AM EST");
    expect(orderCodeMail("01234567", "", at, "Not/AZone").text).toContain("9:00 AM UTC");
  });

  it("goes out as one plain message with its key, and reads the service's answers as the delivery worker does", async () => {
    const calls: { url: string; init: RequestInit }[] = []; let status = 200;
    const mailer = createCodeMailer({ config: { apiKey: ["re", "fake", "k".repeat(20)].join("_"), from: "Hub <hub@example.com>" } as never,
      fetch: (async (url: string, init: RequestInit) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify(status === 200 ? { id: randomUUID() } : { name: "validation_error" }), { status, headers: { "content-type": "application/json" } }); }) as never });
    const mail = { to: BUYER.email, subject: "S", text: "T", idempotencyKey: "k-1" }, signal = new AbortController().signal;
    expect((await mailer(mail, signal)).status).toBe("accepted");
    expect(calls[0]!.url).toMatch(/\/emails$/);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: "Hub <hub@example.com>", to: [BUYER.email], subject: "S", text: "T" });
    expect(new Headers(calls[0]!.init.headers).get("idempotency-key")).toBe("k-1");
    status = 422;
    expect((await mailer(mail, signal)).status).toBe("rejected");
    status = 500;
    expect((await mailer(mail, signal)).status).not.toBe("accepted");
  });
});
