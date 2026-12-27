// The oauth tier end to end (C-35..C-42) against Postgres and hand-written fake providers.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Conflict, NotFound, OAUTH_TOOLKITS, OAUTH_TOOLKIT_INFO, TenantDenied, ValidationFailed, type OauthToolkit } from "@zs/contracts";
import { asService } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import {
  OAUTH_PROVIDERS, browserBindingFor, createConnectionsCallback, createConnectionsSession, createLocalConnectorPort, createOauthWorker,
  verifyConnectAttempt, type ConnectionsWorkerReport, type EdgeDependencies, type OauthClient,
} from "../../src/index.js";
import { OauthPathRefused, readUrl } from "../../src/connections/oauth/provider.js";
import { parseSealKeys } from "../../src/shopify/seal.js";
import { FakeComposio } from "./fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "./fake-oauth.js";
import { CALLBACK_URL, NATIVE_TIER_STUB, addMember, clearConnTables, makeClock, makeWorker, statusOf, type TestClock } from "./harness.js";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const STATE = `conn-state-${"e".repeat(32)}`, KEY = randomBytes(32).toString("base64url"), BODY = { browserBinding: browserBindingFor(KEY) };
const K1 = randomBytes(32).toString("base64"), K2 = randomBytes(32).toString("base64");
const ACCOUNTS: Record<OauthToolkit, [string, string, string]> = {
  etsy: ["77", "HatcheryGoods", "hatcherygoods.etsy.com"], klaviyo: ["Kx12", "Hatchery Goods", "klaviyo.com"],
  shippo: ["", "Shippo account", "goshippo.com"], faire: ["b_brand1", "Hatchery Wholesale", "faire.com"],
};
const ec = (code: string) => ({ outcome: "error", code });

let db: TestDatabase, fx: TwoTenantFixture, composio: FakeComposio, fake: FakeOauth, clock: TestClock;
let reports: ConnectionsWorkerReport[], worker: ReturnType<typeof makeWorker>, deps: EdgeDependencies;
interface Who { tenantId: string; owner: { userId: string; memberId: string } }
let beforeService: (() => Promise<void>) | null = null;
let a: Who & { staff: { userId: string; memberId: string } }, b: Who;

const build = (o: { clients?: Partial<Record<OauthToolkit, OauthClient>>; keys?: ReturnType<typeof parseSealKeys> | null; pass?: { passMs: number } } = {}) => {
  const oauth = createOauthWorker({
    service: async (work) => { await beforeService?.(); return asService(db.servicePool, work); }, newId: randomUUID, clock, sleep: () => new Promise((done) => { setTimeout(done, 20); }), fetch: fake.fetch, report: (e) => reports.push(e),
    config: { clients: o.clients ?? OAUTH_CLIENTS, sealKeys: o.keys === undefined ? parseSealKeys({ current: K1, currentId: "k1" }) : o.keys, callbackUrl: CALLBACK_URL },
  });
  return makeWorker(db, composio, clock, o.pass ?? {}, reports, NATIVE_TIER_STUB, oauth);
};
const use = (w: ReturnType<typeof makeWorker>, offered: readonly OauthToolkit[] = OAUTH_TOOLKITS) => {
  worker = w;
  deps = { db: db.db, clock, generateId: randomUUID, connections: {
    connector: createLocalConnectorPort(w), stateSecrets: { current: STATE }, limiter: { take: async () => ({ ok: true }) }, oauthToolkits: offered,
  } };
};
beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  a = { tenantId: fx.a.tenantId, owner: await addMember(fx, fx.a.tenantId, "owner"), staff: await addMember(fx, fx.a.tenantId, "staff") };
  b = { tenantId: fx.b.tenantId, owner: await addMember(fx, fx.b.tenantId, "owner") };
}, 120_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  await clearConnTables(db, ["connection_credentials", "connection_oauth_attempts"]);
  composio = new FakeComposio(); fake = new FakeOauth(); clock = makeClock(); reports = []; use(build());
});

const q = async <T>(sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows as T[];
const sess = (who: Who = a, actorId = who.owner.userId) => createConnectionsSession(deps, { tenantId: who.tenantId, actorId });
const begin = async (toolkit: OauthToolkit, who: Who = a) => {
  const s = await sess(who).start(toolkit, BODY);
  return { ...s, ...fake.consent(s.authorizeUrl), claims: verifyConnectAttempt({ current: STATE }, s.attempt, clock.now())! };
};
const back = (attempt: string, query: { code?: string; state?: string; error?: string }, key = KEY) =>
  createConnectionsCallback(deps).callback({ attempt, browserKey: key, ...query });
const settle = async (s: { attempt: string; code: string; state: string }) => {
  const out = await back(s.attempt, { code: s.code, state: s.state });
  if (out.kind !== "confirm") throw new Error(`expected confirm, got ${JSON.stringify(out)}`);
  return out.grant;
};
const settleDirect = (s: { claims: { attemptId: string }; code: string; state: string }) =>
  worker.complete({ tenantId: a.tenantId, attemptId: s.claims.attemptId, sessionUri: null, oauth: { code: s.code, state: s.state } });
const connect = async (toolkit: OauthToolkit, who: Who = a) => {
  const grant = await settle(await begin(toolkit, who)), pending = await sess(who).pending(grant);
  return { pending, connection: await sess(who).confirm(grant, { grantId: pending.grantId }) };
};
const credential = async (id: string) => (await q<{ generation: number; access_sealed: string; access_key_id: string; refresh_sealed: string | null; held_until: Date | null }>(
  "SELECT generation::int AS generation, access_sealed, access_key_id, refresh_sealed, held_until FROM connection_credentials WHERE connection_id=$1", [id]))[0];
const attemptRow = async (id: string) => (await q<{ status: string; access_sealed: string | null; refresh_sealed: string | null; verifier_sealed: string | null; revoke_outcome: string | null }>(
  "SELECT status::text AS status, access_sealed, refresh_sealed, verifier_sealed, revoke_outcome FROM connection_oauth_attempts WHERE id=$1", [id]))[0]!;
const conn = async (id: string) => (await q<{ status: string; revoke_outcome: string | null; last_error_code: string | null }>(
  "SELECT status::text AS status, revoke_outcome, last_error_code FROM connections WHERE id=$1", [id]))[0]!;
const run = (connectionId: string, tool: string, args: Record<string, unknown> = {}, who: Who = a) =>
  worker.run({ tenantId: who.tenantId, connectionId, tool, arguments: args });
const orders = (id: string) => run(id, "etsy_list_orders");
const disconnect = (id: string) => sess().disconnect(id, `off:${id}`).then((r) => r.result);

describe("connect (C-35..C-38)", () => {
  it.each(OAUTH_TOOLKITS)("%s: consent, callback, confirm and a sealed token", async (toolkit) => {
    const s = await begin(toolkit), url = new URL(s.authorizeUrl), [account, label, domain] = ACCOUNTS[toolkit];
    expect([s.claims.composioAccountId, s.claims.authConfigId, s.state.length]).toEqual([null, null, 43]);
    expect(url.searchParams.get("code_challenge_method")).toBe(OAUTH_PROVIDERS[toolkit].pkce ? "S256" : null);
    const grant = await settle(s), pending = await sess().pending(grant);
    expect(pending).toMatchObject({ toolkit, accountLabel: label, shopDomain: domain });
    const connection = await sess().confirm(grant, { grantId: pending.grantId });
    expect(connection).toMatchObject({ id: s.claims.connectionId, tier: "oauth", toolkit, status: "active", accountLabel: label, accountDomain: domain });
    const [row] = await q<{ external_account_id: string }>("SELECT external_account_id FROM connections WHERE id=$1", [connection.id]);
    if (toolkit === "shippo") expect(row!.external_account_id).toMatch(/^[0-9a-f]{32}$/); else expect(row!.external_account_id).toBe(account);
    // Nothing readable at rest, and the attempt keeps nothing.
    const kept = JSON.stringify(await q("SELECT * FROM connection_credentials")) + JSON.stringify(await q("SELECT * FROM connection_oauth_attempts"));
    expect(kept).not.toMatch(/-access-|-refresh-|code-1/);
    expect(await attemptRow(s.claims.attemptId)).toMatchObject({ status: "confirmed", access_sealed: null, refresh_sealed: null, verifier_sealed: null });
    // C-35: this tier never reaches Composio. C-40: no redirect is followed.
    expect([composio.calls.length, fake.calls.every((c) => c.redirect === "error")]).toEqual([0, true]);
  });

  it("offers only what is switched on, to owners, with no store address", async () => {
    use(build(), ["etsy"]);
    expect(await sess().offered()).toEqual({ toolkits: ["etsy"] });
    await expect(sess(a, a.staff.userId).offered()).rejects.toBeInstanceOf(TenantDenied);
    await expect(sess(a, a.staff.userId).start("etsy", BODY)).rejects.toBeInstanceOf(TenantDenied);
    await expect(sess().start("faire", BODY)).rejects.toBeInstanceOf(NotFound);
    await expect(sess().start("etsy", { ...BODY, shopDomain: "x.myshopify.com" })).rejects.toBeInstanceOf(ValidationFailed);
    // Offered here but with no app on the worker.
    use(build({ clients: {} }));
    await expect(sess().start("etsy", BODY)).rejects.toBeInstanceOf(NotFound);
    expect(await q("SELECT 1 FROM connection_oauth_attempts")).toEqual([]);
  });

  it("refuses a wrong state, a denial, a missing code and another browser without calling the provider", async () => {
    const s = await begin("etsy");
    expect(await back(s.attempt, { code: s.code, state: "A".repeat(43) })).toMatchObject({ kind: "error", reason: "attempt_changed" });
    expect(await back(s.attempt, { error: "access_denied", state: s.state })).toMatchObject({ kind: "error", reason: "not_connected" });
    expect(await back(s.attempt, { code: s.code, state: s.state, error: "x" })).toMatchObject({ kind: "error", reason: "not_connected" });
    expect(await back(s.attempt, { state: s.state })).toMatchObject({ kind: "error", reason: "not_connected" });
    // A refusal that does not carry this attempt's state is another tab's, or nobody's: the attempt stands.
    for (const state of [{}, { state: "short" }, { state: "A".repeat(43) }]) for (const answer of [{ code: s.code }, { error: "access_denied" }, {}]) {
      expect(await back(s.attempt, { ...answer, ...state })).toMatchObject({ kind: "error", reason: "attempt_changed" });
    }
    expect(await back(s.attempt, { code: s.code, state: s.state }, randomBytes(32).toString("base64url"))).toMatchObject({ reason: "browser_mismatch" });
    expect(fake.calls).toEqual([]);
    // Neither does a worker that is missing the provider's settings.
    use(build({ clients: {} }));
    expect(await back(s.attempt, s)).toMatchObject({ reason: "provider_unavailable" });
    use(build());
    // Nothing above used the attempt up.
    await settle(s);
  });

  it("does not take one attempt's answer for another", async () => {
    const mine = await begin("etsy"), other = await begin("etsy", b);
    expect(await back(mine.attempt, { code: other.code, state: other.state })).toMatchObject({ reason: "attempt_changed" });
    expect(await worker.complete({ tenantId: b.tenantId, attemptId: mine.claims.attemptId, sessionUri: null, oauth: { code: mine.code, state: mine.state } }))
      .toMatchObject({ outcome: "refused", reason: "invalid_attempt" });
    expect(fake.calls).toEqual([]);
  });

  it("presents a code once and answers a repeat from the attempt", async () => {
    const s = await begin("etsy");
    await settle(s); await settle(s);
    expect(fake.count("exchange")).toBe(1);
    // An answer that was lost: the code is not sent again.
    const lost = await begin("klaviyo");
    fake.override({ step: "exchange", throws: true });
    expect(await back(lost.attempt, lost)).toMatchObject({ reason: "provider_unavailable" });
    expect(await back(lost.attempt, lost)).toMatchObject({ reason: "not_connected" });
    expect(fake.count("exchange")).toBe(2);
  });

  it("lets one of two callbacks at once send the code", async () => {
    const s = await begin("etsy"), out = await Promise.all([back(s.attempt, s), back(s.attempt, s)]);
    expect(fake.count("exchange")).toBe(1);
    expect(out.map((o) => o.kind).sort()).toContain("confirm");
  });

  it("reads the account again after a passing failure, with the token it kept", async () => {
    const s = await begin("etsy");
    fake.override({ step: "read", status: 503 });
    expect(await back(s.attempt, s)).toMatchObject({ kind: "pending" });
    await settle(s);
    expect(fake.count("exchange")).toBe(1);
  });

  it("lets the owner's refusal stand after a token arrived", async () => {
    for (const failed of [true, false]) {
      const s = await begin("etsy");
      if (failed) fake.override({ step: "read", status: 503 });
      expect((await back(s.attempt, s)).kind).toBe(failed ? "pending" : "confirm");
      const reads = fake.count("read");
      expect(await back(s.attempt, { error: "access_denied", state: s.state })).toMatchObject({ kind: "error", reason: "not_connected" });
      expect(fake.count("read")).toBe(reads);
      expect(await q("SELECT 1 FROM connections WHERE id=$1", [s.claims.connectionId])).toEqual([]);
    }
  });

  it("ends the access when there is no account to name", async () => {
    fake.reads["/v3/application/users/me"] = { user_id: 5 };
    const s = await begin("etsy");
    expect(await back(s.attempt, s)).toMatchObject({ reason: "not_connected" });
    expect([fake.count("revoke"), fake.liveTokens(), await attemptRow(s.claims.attemptId)])
      .toEqual([1, 0, { status: "cancelled", access_sealed: null, refresh_sealed: null, verifier_sealed: null, revoke_outcome: "revoked" }]);
  });

  it("keeps the answer another callback stored first, and does not end its access", async () => {
    for (const second of [{ status: 200, body: { user_id: 5 } }, { status: 200, body: { user_id: 6, shop_id: 78 } }]) {
      const s = await begin("etsy");
      fake.override({ step: "read", status: 503 });
      await back(s.attempt, s);
      if (second.body.shop_id) fake.reads["/v3/application/shops/78"] = { shop_id: 78, shop_name: "Other" };
      fake.gate = async (step) => { if (step === "read") { fake.gate = null; await settleDirect(s); fake.override({ step: "read", path: /users\/me/, ...second }); } };
      expect(await worker.complete({ tenantId: a.tenantId, attemptId: s.claims.attemptId, sessionUri: null, oauth: s })).toMatchObject({ outcome: "verified", externalAccountId: "77" });
      expect([(await attemptRow(s.claims.attemptId)).status, fake.count("revoke")]).toEqual(["verified", 0]);
    }
  });

  it("does not keep access that ends soon with nothing to renew it", async () => {
    const s = await begin("etsy");
    fake.override({ step: "exchange", body: { access_token: "only-this", expires_in: 3600 } });
    expect(await back(s.attempt, s)).toMatchObject({ reason: "not_connected" });
    expect([fake.count("revoke"), (await attemptRow(s.claims.attemptId)).access_sealed]).toEqual([1, null]);
  });

  it("leaves a newer connect alone when an older one of the other tier comes back", async () => {
    const s = await begin("etsy"), cb = createConnectionsCallback(deps);
    expect(await cb.callback({ attempt: s.attempt, browserKey: KEY, sessionUri: "https://x.example.test/s" })).toMatchObject({ reason: "attempt_changed" });
    expect(await cb.callback({ attempt: s.attempt, browserKey: KEY, accountId: "ca_other" })).toMatchObject({ reason: "attempt_changed" });
    expect(fake.calls).toEqual([]);
    await settle(s);
  });

  it("refuses an expired attempt, and a second connection of the same app", async () => {
    const s = await begin("etsy");
    clock.ms += 10 * MIN;
    expect((await worker.complete({ tenantId: a.tenantId, attemptId: s.claims.attemptId, sessionUri: null, oauth: s }))).toMatchObject({ reason: "expired" });
    await connect("etsy");
    await expect(sess().start("etsy", BODY)).rejects.toBeInstanceOf(Conflict);
    expect((await connect("etsy", b)).connection.status).toBe("active");
  });
});

describe("cancel and sweep (C-9, C-36, C-39)", () => {
  it("revokes a waiting account, and a cancelled one cannot be confirmed", async () => {
    const s = await begin("etsy"), grant = await settle(s), { grantId } = await sess().pending(grant);
    expect(await sess().cancel({ grant })).toEqual({ cancelled: true, revokeFailed: false });
    expect([fake.liveTokens(), (await attemptRow(s.claims.attemptId)).status]).toEqual([0, "cancelled"]);
    await expect(sess().confirm(grant, { grantId })).rejects.toBeInstanceOf(Conflict);
    expect(await q("SELECT 1 FROM connections")).toEqual([]);
  });

  it("keeps and then revokes tokens that arrive while the owner cancels", async () => {
    const s = await begin("etsy");
    fake.gate = async (step) => {
      if (step !== "exchange") return;
      fake.gate = null;
      expect(await worker.cancel({ tenantId: a.tenantId, attemptId: s.claims.attemptId })).toMatchObject({ outcome: "refused", code: "in_progress" });
    };
    expect(await back(s.attempt, s)).toMatchObject({ kind: "invalid" });
    expect([fake.liveTokens(), (await attemptRow(s.claims.attemptId)).status]).toEqual([2, "cancelling"]);
    expect((await worker.pass()).swept).toBe(1);
    expect([fake.liveTokens(), await attemptRow(s.claims.attemptId)]).toEqual([0, expect.objectContaining({ status: "cancelled", access_sealed: null })]);
  });

  it("keeps tokens that are stored while a cancel closes the attempt", async () => {
    const s = await begin("etsy"), id = s.claims.attemptId;
    await settle(s);
    const [t] = await q<Record<string, unknown>>("SELECT access_sealed, access_key_id, refresh_sealed, refresh_key_id FROM connection_oauth_attempts WHERE id=$1", [id]);
    await q(`UPDATE connection_oauth_attempts SET status='started', external_account_id=NULL, account_domain=NULL, account_label=NULL, claimed_until=NULL,
      access_sealed=NULL, access_key_id=NULL, refresh_sealed=NULL, refresh_key_id=NULL, access_expires_at=NULL WHERE id=$1`, [id]);
    // The cancel reads an attempt with no token. The late exchange stores one before the cancel writes its end.
    let calls = 0; // which tier it is, the claim, the end
    beforeService = async () => {
      calls += 1;
      if (calls === 3) await q("UPDATE connection_oauth_attempts SET access_sealed=$2, access_key_id=$3, refresh_sealed=$4, refresh_key_id=$5 WHERE id=$1",
        [id, t!["access_sealed"], t!["access_key_id"], t!["refresh_sealed"], t!["refresh_key_id"]]);
    };
    try { await expect(worker.cancel({ tenantId: a.tenantId, attemptId: id })).rejects.toThrow("unavailable"); } finally { beforeService = null; }
    expect(await attemptRow(id)).toMatchObject({ status: "cancelling", access_sealed: t!["access_sealed"] });
    expect((await worker.pass()).swept).toBe(1);
    expect([fake.liveTokens(), (await attemptRow(id)).status]).toEqual([0, "cancelled"]);
  });

  it("sweeps an attempt that nobody finished, and says when Shippo could not be told", async () => {
    const left = await begin("faire"); await settle(left);
    const shippo = await begin("shippo"); await settle(shippo);
    clock.ms += 10 * MIN + DAY;
    expect((await worker.pass()).swept).toBe(2);
    expect(await attemptRow(left.claims.attemptId)).toMatchObject({ status: "swept", access_sealed: null, revoke_outcome: "revoked" });
    expect(await attemptRow(shippo.claims.attemptId)).toMatchObject({ status: "swept", access_sealed: null, revoke_outcome: "failed" });
  });
});

describe("reads (C-40, C-41)", () => {
  const CASES: [OauthToolkit, string, Record<string, unknown>, (d: any) => unknown, unknown][] = [
    ["etsy", "etsy_list_orders", {}, (d) => [d.orders[0].id, d.orders[0].total, d.orders[0].shipments[0].trackingNumber], ["4001", { amount: "59.00", currency: "USD" }, "9400100"]],
    ["etsy", "etsy_get_order", { orderId: "4001" }, (d) => d.order.items, [{ title: "Enamel mug", quantity: 2, price: { amount: "27.00", currency: "USD" } }]],
    ["klaviyo", "klaviyo_list_campaigns", {}, (d) => d.campaigns[0].name, "Fall"],
    ["klaviyo", "klaviyo_list_lists", {}, (d) => d.lists[0].name, "Newsletter"],
    ["klaviyo", "klaviyo_list_metrics", { limit: 2 }, (d) => d.metrics.length, 2],
    ["shippo", "shippo_list_shipments", { trackingStatus: "transit" }, (d) => [d.shipments[0].trackingNumber, d.shipments[0].trackingStatus], ["9400", "transit"]],
    ["shippo", "shippo_track_shipment", { carrier: "usps", trackingNumber: "9400100" }, (d) => [d.tracking.current.status, d.tracking.history.length], ["delivered", 1]],
    ["faire", "faire_list_orders", {}, (d) => [d.orders[0].number, d.orders[0].retailerId, d.more], ["ABC123", "r_77", false]],
    ["faire", "faire_get_order", { orderId: "bo_abc123" }, (d) => d.order.items[0].price, { amountMinor: 900, currency: "USD" }],
  ];
  it("covers every tool", () => expect(CASES.map((c) => c[1]).sort()).toEqual(OAUTH_TOOLKIT_INFO.flatMap((t) => t.tools.map((x) => x.name)).sort()));
  it.each(CASES)("%s: %s answers with the allowed fields only", async (toolkit, tool, args, pick, expected) => {
    const { connection } = await connect(toolkit), out = await run(connection.id, tool, args);
    if (out.outcome !== "ok") throw new Error(JSON.stringify(out));
    expect(pick(out.data)).toEqual(expected);
    const said = JSON.stringify(out.data) + JSON.stringify(reports);
    for (const secret of [...Object.values(BUYER), "labels.example.test", "commission", "-access-"]) expect(said).not.toContain(secret);
    expect(await run(connection.id, tool, { ...args, surprise: 1 })).toMatchObject(ec("invalid_arguments"));
  });

  it("sends nothing but GET reads and the token and revoke calls", async () => {
    for (const [toolkit, tool, args] of CASES) {
      const live = await q<{ id: string }>("SELECT id FROM connections WHERE toolkit=$1 AND status='active'", [toolkit]);
      await run(live[0]?.id ?? (await connect(toolkit)).connection.id, tool, args);
    }
    expect(fake.calls.filter((c) => c.step === "read" && c.method !== "GET")).toEqual([]);
    expect(fake.calls.filter((c) => c.step !== "read" && c.method !== "POST")).toEqual([]);
  });

  it("cannot build an address that is not on the read list", () => {
    const bad: [OauthToolkit, string][] = [
      ["shippo", "/shipments"], ["shippo", "/transactions/tx1"], ["shippo", "/orders"], ["shippo", "/tracks/usps/../../transactions"], ["shippo", "/tracks/usps/%2e%2e"],
      ["shippo", "/transactions?async=false"], ["shippo", "/transactions\n"], ["etsy", "/v3/application/shops/77/listings"], ["etsy", "/v3/application/shops/77/receipts/4001/tracking"],
      ["etsy", "//evil.example/v3/application/users/me"], ["klaviyo", "/api/profiles"], ["klaviyo", "/api/events"],
      ["faire", "/external-api/v2/orders/bo_abc123/shipments"], ["faire", "/external-api/v2/orders/bo_abc123/processing"], ["faire", "/external-api/v2/products"],
    ];
    for (const [toolkit, path] of bad) expect(() => readUrl(OAUTH_PROVIDERS[toolkit], { path }), path).toThrow(OauthPathRefused);
  });

  it("keeps one business out of another's connection", async () => {
    const { connection } = await connect("etsy"), before = fake.calls.length;
    expect(await run(connection.id, "etsy_list_orders", {}, b)).toMatchObject(ec("not_found"));
    expect(await worker.disconnect({ tenantId: b.tenantId, connectionId: connection.id })).toMatchObject({ outcome: "not_found" });
    await expect(sess(b).disconnect(connection.id, "off:other")).rejects.toBeInstanceOf(NotFound);
    expect([await sess(b).list(), fake.calls.length, (await conn(connection.id)).status]).toEqual([{ items: [] }, before, "active"]);
  });

  it("refuses another app's tool, and turns provider answers into our codes", async () => {
    const { connection: { id } } = await connect("etsy");
    expect(await run(id, "faire_list_orders")).toMatchObject(ec("not_found"));
    for (const [status, code] of [[404, "not_found"], [500, "provider_unavailable"], [302, "provider_unavailable"]] as const) {
      fake.override({ step: "read", status });
      expect(await orders(id)).toMatchObject(ec(code));
    }
    fake.override({ step: "read", status: 429, headers: { "retry-after": "17" } });
    expect(await orders(id)).toEqual({ ...ec("provider_rate_limited"), retryAfterSeconds: 17 });
    fake.override({ step: "read", body: { results: "nope" } });
    expect(await orders(id)).toMatchObject(ec("provider_unavailable"));
    fake.override({ step: "read", status: 403 });
    expect(await orders(id)).toMatchObject(ec("provider_permission_denied"));
    expect(await conn(id)).toMatchObject({ status: "active", last_error_code: "provider_permission_denied" });
    expect((await orders(id)).outcome).toBe("ok");
    expect(await conn(id)).toMatchObject({ last_error_code: null });
  });

  it("keeps an order that has no items or shipments yet", async () => {
    const { connection: { id } } = await connect("etsy");
    fake.reads["/v3/application/shops/77/receipts"] = { results: [{ receipt_id: 9 }, { status: "no id" }] };
    expect(await orders(id)).toMatchObject({ outcome: "ok", data: { orders: [{ id: "9", items: [], shipments: [], total: null }] } });
  });

  it("asks Faire for recent orders and says when newer ones were left out", async () => {
    const { connection: { id } } = await connect("faire");
    const page = Array.from({ length: 50 }, (_, i) => ({ id: `bo_${i}`, created_at: new Date(clock.ms - DAY + i * MIN).toISOString() }));
    fake.reads["/external-api/v2/orders"] = { orders: page };
    const out = await run(id, "faire_list_orders", { limit: 5 }) as { data: { orders: { id: string }[]; more: boolean } };
    expect([out.data.orders.map((o) => o.id), out.data.more]).toEqual([["bo_49", "bo_48", "bo_47", "bo_46", "bo_45"], true]);
    expect(fake.calls.at(-1)!.url.searchParams.get("created_at_min")).toBe(new Date(clock.ms - 30 * DAY).toISOString());
  });
});

describe("refresh (C-39)", () => {
  it("renews five minutes early and stores the new pair", async () => {
    const { connection: { id } } = await connect("etsy"), first = await credential(id);
    clock.ms += 54 * MIN;
    await orders(id); expect(fake.count("refresh")).toBe(0);
    clock.ms += MIN;
    expect((await orders(id)).outcome).toBe("ok");
    const next = await credential(id);
    expect([fake.count("refresh"), next!.generation, next!.held_until, next!.access_sealed === first!.access_sealed]).toEqual([1, 2, null, false]);
    expect((await orders(id)).outcome).toBe("ok");
    expect(fake.count("refresh")).toBe(1);
  });

  it("sends one refresh for reads that arrive together", async () => {
    const { connection: { id } } = await connect("klaviyo");
    clock.ms += 56 * MIN;
    const out = await Promise.all(Array.from({ length: 4 }, () => run(id, "klaviyo_list_lists")));
    expect([out.map((o) => o.outcome), fake.count("refresh"), (await credential(id))!.generation]).toEqual([["ok", "ok", "ok", "ok"], 1, 2]);
  });

  it("waits for a refresh in progress when the old token has ended", async () => {
    const { connection: { id } } = await connect("etsy");
    clock.ms += 2 * HOUR;
    const out = await Promise.all(Array.from({ length: 4 }, () => orders(id)));
    expect([out.map((o) => o.outcome), fake.count("refresh")]).toEqual([["ok", "ok", "ok", "ok"], 1]);
  });

  it("does not ask for a reconnect over tokens that were replaced meanwhile", async () => {
    const { connection: { id } } = await connect("etsy");
    fake.override({ step: "read", status: 401, times: 2 });
    fake.gate = async (step) => {
      if (step !== "read" || fake.count("refresh") === 0) return;
      fake.gate = null; await q("UPDATE connection_credentials SET generation=generation+1 WHERE connection_id=$1", [id]);
    };
    expect(await orders(id)).toMatchObject(ec("provider_unavailable"));
    expect((await conn(id)).status).toBe("active");
    expect((await orders(id)).outcome).toBe("ok");
  });

  it("does not ask for a reconnect while another call is renewing the tokens", async () => {
    const { connection: { id } } = await connect("faire");
    fake.override({ step: "read", status: 401 });
    fake.gate = async (step) => {
      if (step === "read") await q("UPDATE connection_credentials SET held_until=$2 WHERE connection_id=$1", [id, new Date(clock.ms + MIN)]);
    };
    expect(await run(id, "faire_list_orders")).toMatchObject(ec("provider_unavailable"));
    expect((await conn(id)).status).toBe("active");
    fake.gate = null; clock.ms += 2 * MIN;
    fake.override({ step: "read", status: 401 });
    expect(await run(id, "faire_list_orders")).toMatchObject(ec("connection_needs_reconnect"));
  });

  it("keeps using a token that still works when a refresh fails for a passing reason", async () => {
    const { connection: { id } } = await connect("etsy");
    clock.ms += 56 * MIN;
    fake.override({ step: "refresh", status: 503 });
    expect((await orders(id)).outcome).toBe("ok");
    clock.ms += 5 * MIN;
    fake.override({ step: "refresh", throws: true });
    expect(await orders(id)).toMatchObject(ec("provider_unavailable"));
    fake.override({ step: "refresh", status: 429, headers: { "retry-after": "17" } });
    expect(await orders(id)).toMatchObject({ ...ec("provider_rate_limited"), retryAfterSeconds: 17 });
    expect((await conn(id)).status).toBe("active");
    expect((await orders(id)).outcome).toBe("ok");
  });

  it("asks for a reconnect on invalid_grant, and only then", async () => {
    const { connection: { id } } = await connect("etsy");
    clock.ms += HOUR;
    fake.override({ step: "refresh", status: 400, body: { error: "invalid_request" } });
    expect(await orders(id)).toMatchObject(ec("provider_unavailable"));
    fake.override({ step: "refresh", status: 400, body: { error: "invalid_grant" } });
    expect(await orders(id)).toMatchObject(ec("connection_needs_reconnect"));
    expect(await statusOf(fx, a.tenantId, id)).toMatchObject({ status: "reauthorize", reauthorize_reason: "auth_error" });
    const calls = fake.calls.length;
    expect([await orders(id), fake.calls.length]).toEqual([expect.objectContaining(ec("connection_needs_reconnect")), calls]);
  });

  it("gives a refused token one refresh and one more try", async () => {
    const { connection: { id } } = await connect("etsy");
    fake.expireAccess();
    expect((await orders(id)).outcome).toBe("ok");
    expect(fake.count("refresh")).toBe(1);
    fake.override({ step: "read", status: 401, times: 2 });
    expect(await orders(id)).toMatchObject(ec("connection_needs_reconnect"));
    expect(fake.count("refresh")).toBe(2);
  });

  it("asks for a reconnect at once where there is nothing to refresh with", async () => {
    for (const [toolkit, tool] of [["shippo", "shippo_list_shipments"], ["faire", "faire_list_orders"]] as const) {
      const { connection: { id } } = await connect(toolkit);
      fake.expireAccess();
      expect(await run(id, tool)).toMatchObject(ec("connection_needs_reconnect"));
    }
    expect(fake.count("refresh")).toBe(0);
  });

  it("opens tokens sealed with the previous key, and never with a wrong one", async () => {
    const { connection: { id } } = await connect("etsy");
    use(build({ keys: parseSealKeys({ current: K2, currentId: "k2", previous: K1, previousId: "k1" }) }));
    expect((await orders(id)).outcome).toBe("ok");
    clock.ms += HOUR;
    await orders(id);
    expect((await credential(id))!.access_key_id).toBe("k2");
    use(build());
    expect((await orders(id)).outcome).toBe("error");
    expect(reports.some((r) => r.kind === "oauth_unsealable")).toBe(true);
    // A key we lost is ours to fix: the owner is not asked to reconnect.
    expect((await conn(id)).status).toBe("active");
  });

  it("moves tokens to the current key on the next pass, so the previous one can go", async () => {
    const ids = [(await connect("klaviyo")).connection.id, (await connect("faire")).connection.id];
    use(build({ keys: parseSealKeys({ current: K2, currentId: "k2", previous: K1, previousId: "k1" }) }));
    await worker.pass();
    use(build({ keys: parseSealKeys({ current: K2, currentId: "k2" }) }));
    expect([(await run(ids[0]!, "klaviyo_list_lists")).outcome, (await run(ids[1]!, "faire_list_orders")).outcome]).toEqual(["ok", "ok"]);
    expect([(await credential(ids[0]!))!.generation, fake.count("refresh")]).toEqual([1, 0]);
    clock.ms += HOUR;
    expect((await run(ids[0]!, "klaviyo_list_lists")).outcome).toBe("ok");
  });

  it("does not open one connection's token in another's row", async () => {
    const mine = (await connect("etsy")).connection.id, theirs = (await connect("etsy", b)).connection.id;
    await q("UPDATE connection_credentials SET access_sealed=(SELECT access_sealed FROM connection_credentials WHERE connection_id=$1), refresh_sealed=NULL, refresh_key_id=NULL WHERE connection_id=$2", [theirs, mine]);
    const before = fake.calls.length;
    expect([(await orders(mine)).outcome, fake.calls.length]).toEqual(["error", before]);
  });
});

describe("disconnect and the pass (C-9, C-39)", () => {
  it.each(["etsy", "klaviyo", "faire"] as const)("%s: revokes, then deletes the tokens", async (toolkit) => {
    const { connection: { id } } = await connect(toolkit);
    expect(await disconnect(id)).toMatchObject({ status: "disconnected", accountLabel: null, revokeFailed: false });
    expect([fake.count("revoke"), fake.liveTokens(), await credential(id)]).toEqual([1, 0, undefined]);
    expect((await connect(toolkit)).connection.id).not.toBe(id);
  });

  it("shippo: deletes the token and says the app is still allowed at Shippo", async () => {
    const { connection: { id } } = await connect("shippo");
    expect(await disconnect(id)).toMatchObject({ status: "disconnected", revokeFailed: true });
    expect(await credential(id)).toBeUndefined();
  });

  it("tries a revoke again for 24 hours, then deletes the tokens", async () => {
    const { connection: { id } } = await connect("etsy");
    fake.override({ step: "revoke", status: 503, times: 99 });
    expect((await disconnect(id)).status).toBe("disconnecting");
    expect(await credential(id)).toBeDefined();
    clock.ms += DAY - 1;
    await worker.pass();
    expect((await conn(id)).status).toBe("disconnecting");
    clock.ms += 1;
    await worker.pass();
    expect([await conn(id), await credential(id)]).toEqual([{ status: "disconnected", revoke_outcome: "failed", last_error_code: "revoke_failed" }, undefined]);
  });

  it("finishes a revoke on the next pass", async () => {
    const { connection: { id } } = await connect("klaviyo");
    fake.override({ step: "revoke", status: 429 });
    await disconnect(id);
    expect((await worker.pass()).disconnected).toBe(1);
    expect([await conn(id), fake.liveTokens()]).toEqual([{ status: "disconnected", revoke_outcome: "revoked", last_error_code: null }, 0]);
  });

  it("checks a connection once a day, which keeps its refresh token in use", async () => {
    const { connection: { id } } = await connect("etsy");
    await worker.pass(); expect(fake.count("refresh")).toBe(0);
    clock.ms += DAY;
    expect((await worker.pass()).checked).toBe(1);
    expect([fake.count("refresh"), (await conn(id)).status]).toEqual([1, "active"]);
    clock.ms += DAY;
    fake.override({ step: "refresh", status: 400, body: { error: "invalid_grant" } });
    await worker.pass();
    expect((await conn(id)).status).toBe("reauthorize");
    expect((await disconnect(id)).status).toBe("disconnected");
  });

  it("still ends what is left when the whole tier is switched off", async () => {
    const { connection: { id } } = await connect("etsy"), s = await begin("klaviyo"); await settle(s);
    use(build({ clients: {}, keys: null }));
    expect((await disconnect(id)).status).toBe("disconnecting");
    clock.ms += DAY + 10 * MIN;
    await worker.pass();
    expect([await conn(id), await credential(id)]).toEqual([{ status: "disconnected", revoke_outcome: "failed", last_error_code: "revoke_failed" }, undefined]);
    clock.ms += DAY;
    await worker.pass();
    expect(await attemptRow(s.claims.attemptId)).toMatchObject({ status: "swept", access_sealed: null, revoke_outcome: "failed" });
  });

  it("takes any whole number of milliseconds for a pass", async () => {
    use(build({ pass: { passMs: 20_001 } }));
    expect(await worker.pass()).toMatchObject({ stopped: null });
  });

  it("counts what a pass finished before its time ran out", async () => {
    for (const who of [a, b]) await settle(await begin("faire", who));
    clock.ms += 10 * MIN + DAY;
    fake.gate = async (step) => { if (step === "revoke") clock.ms += 30_000; };
    expect(await worker.pass()).toMatchObject({ swept: 1, stopped: "time" });
  });

  it("does not take back a connect that the owner confirms while the pass runs", async () => {
    const s = await begin("faire"); await settle(s);
    clock.ms += 10 * MIN + DAY;
    // The row changes between the pass choosing it and moving it.
    await q(`CREATE FUNCTION test_confirm() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.claimed_until IS NOT NULL AND OLD.claimed_until IS NULL AND NEW.status='verified' THEN NEW.status='confirmed'; NEW.access_sealed=NULL; NEW.access_key_id=NULL; END IF;
      RETURN NEW; END $$`);
    await q("CREATE TRIGGER test_confirm BEFORE UPDATE ON connection_oauth_attempts FOR EACH ROW EXECUTE FUNCTION test_confirm()");
    try { await worker.pass(); } finally { await q("DROP FUNCTION test_confirm() CASCADE"); }
    expect([(await attemptRow(s.claims.attemptId)).status, fake.count("revoke")]).toEqual(["confirmed", 0]);
  });

  it("leaves a connection alone when its app's keys are gone", async () => {
    const { connection: { id } } = await connect("etsy");
    use(build({ clients: {} }));
    expect(await orders(id)).toMatchObject(ec("provider_unavailable"));
    clock.ms += DAY;
    await worker.pass();
    expect((await conn(id)).status).toBe("active");
    expect(reports.some((r) => r.kind === "oauth_not_configured")).toBe(true);
  });
});
