// Faire order replies end to end (connections.md C-34, C-44): API, signed port, worker, a fake Faire, and the operator's
// erasure (db:hosted-order-erase --toolkit faire). Every buyer is synthetic.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONNECT_ATTEMPT_HEADER as ATT, CONNECT_BROWSER_KEY_HEADER as BRK, CONNECT_GRANT_HEADER as GRT, draftOrderReplyOutputSchema } from "@zs/contracts";
import { browserBindingFor, createHttpConnectorPort, createLocalStubSessionCheck, createOauthWorker, type ConnectionsWorkerReport } from "@zs/core";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { parseConnectionsApiEnv } from "../src/connections/api-env.js";
import { parseConnectionsEnv } from "../src/connections/config.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { startConnectionsWorker } from "../src/connections/start.js";
import { parseHostedOrderEraseArgs, runHostedOrderErase } from "../src/hosted-order-erase.js";
import { api } from "./api-test-kit.js";
import { FAKE_REF } from "./fake-gotrue.js";
import { call, clock, errorOf, NOW, ORIGIN, rows, SECRET, signedInMember, useHarness, type MemberSetup } from "./setup/t11-helpers.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "../../../packages/core/test/connections/fake-oauth.js";
import { CALLBACK_URL, makeClock, makeWorker, NATIVE_TIER_STUB } from "../../../packages/core/test/connections/harness.js";
import { parseSealKeys } from "../../../packages/core/src/shopify/seal.js";

const HOST = "worker.haldenrowe.example", INTERNAL = ["conn", "internal", "f".repeat(32)].join("-"), TRACK = "1Z999", ANN = "ann@cornershop.example";
const BROWSER = randomBytes(32).toString("base64url"), KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" });
const YES = { orderNumber: "ABC123", buyerId: "r_77", email: ANN }, HIDDEN = /r_77|Corner Shop|abc123|1Z999|@|Ada/i;
const fake = new FakeOauth(), reports: ConnectionsWorkerReport[] = [];
let staff: MemberSetup, on: App, linksOff: App, workerOff: App, oldWorker: App, contactId: string;

const getH = useHarness({ clock }, async (h) => { staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"); }, 120_000);

/** The API and the worker as two apps, with only the signed request between them. `old` is a worker from before C-44. */
const build = (apiLinks: boolean, workerLinks: boolean, old = false): App => {
  const h = getH(), time = makeClock(Date.parse(NOW));
  const oauth = createOauthWorker({
    service: (work) => asService(h.database.servicePool, work), newId: randomUUID, clock: time, sleep: async () => undefined, fetch: fake.fetch,
    report: (e) => { reports.push(e); }, config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL },
  });
  const worker = connectionsInternalRoutes({
    worker: makeWorker(h.database, new FakeComposio(), time, {}, reports, NATIVE_TIER_STUB, oauth, true, workerLinks), native: null,
    env: "preview", secrets: { current: INTERNAL }, clock });
  return createApp({
    verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock), clock,
    db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    connections: { connector: createHttpConnectorPort({ workerUrl: `https://${HOST}`, env: "preview", secrets: { current: INTERNAL }, clock,
      fetch: async (i, init) => {
        const { pathname } = new URL(String(i));
        if (old && pathname.endsWith("/order_buyer")) return new Response("not found", { status: 404 });
        if (old && pathname.endsWith("/order_lookup")) return Response.json({ error: { code: "ValidationFailed" } }, { status: 400 });
        return worker.request(String(i), init);
      } }),
    stateSecrets: { current: "s".repeat(40) }, returnUrl: "https://app.haldenrowe.example/account/connections",
    limiter: { take: async () => ({ ok: true as const }) }, orderReplies: true, orderReplyLinks: apiLinks, oauthToolkits: ["etsy", "faire"] },
  });
};
const connectFaire = async () => {
  const owner = api(on, getH().a.token), CP = "/v1/connections";
  const begun = await owner.post(`${CP}/faire/connect`, { browserBinding: browserBindingFor(BROWSER) }, { key: null });
  const code = fake.consent((begun.body as { authorizeUrl: string }).authorizeUrl);
  const back = await on.request(`/oauth/connections/callback?${new URLSearchParams({ ...code })}`,
    { headers: { [ATT]: begun.headers.get(ATT)!, [BRK]: BROWSER } });
  const headers = { [GRT]: back.headers.get(GRT)! }, pending = await owner.req("GET", `${CP}/pending`, { headers });
  const done = await owner.req("POST", `${CP}/confirm`, { headers, body: { grantId: (pending.body as { grantId: string }).grantId } });
  expect(done.body).toMatchObject({ toolkit: "faire", status: "active" });
};
/** Our own random IDs can hold any hex digits, "ada" among them. */
const noIds = (v: unknown) => JSON.stringify(v).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "ID");
const path = (step = "", id = contactId) => `/v1/contacts/${id}/buyer-link${step}`;
const owner = (method: string, to: string, body?: unknown, app = on, token = getH().a.token) =>
  call(app, method, to, { token, ...(method === "GET" || to.endsWith("/preview") ? {} : { key: randomUUID() }), ...(body === undefined ? {} : { body }) });
const ask = (app: App, orderNumber = "#ABC123") =>
  call(app, "POST", "/v1/inbox/order-replies", { token: staff.token, key: randomUUID(), body: { contactId, orderNumber } });
const bodyOf = async (id: string) => (await rows<{ body: string }>(getH(), "SELECT body FROM inbox_replies WHERE id=$1", [id]))[0]!.body;
const drafted = async () => draftOrderReplyOutputSchema.parse((await ask(on)).body).result;

beforeAll(async () => {
  [on, linksOff, workerOff, oldWorker] = [build(true, true), build(false, true), build(true, false), build(true, true, true)];
  await connectFaire();
  contactId = (await call(on, "POST", "/v1/crm/contacts",
    { token: getH().a.token, key: randomUUID(), body: { displayName: "Ann", email: ANN } })).body.result.contact.id as string;
});
beforeEach(async () => {
  fake.clearOverrides();
  if ((await owner("GET", path())).body.link === null) expect((await owner("POST", path(), YES)).status).toBe(201);
  reports.length = 0;
});

describe("the owner's link over HTTP (C-44)", () => {
  it("is shown, made, read and ended by an owner; the worker's log names nobody", async () => {
    const live = (await owner("GET", path())).body.link.id;
    expect((await owner("POST", path("/end"))).status).toBe(400);
    expect((await owner("POST", path("/end"), { linkId: randomUUID() })).status).toBe(404);
    expect((await owner("POST", path("/end"), { linkId: live })).status).toBe(200);
    const shown = await owner("POST", path("/preview"), { orderNumber: "#ABC123" });
    expect([shown.status, shown.body, shown.headers.get("cache-control")]).toEqual(
      [200, { buyer: { id: "r_77", name: "Corner Shop" }, email: ANN }, expect.stringContaining("no-store")]);
    const made = await owner("POST", path(), YES);
    expect(made.status).toBe(201);
    expect(noIds(made.body)).not.toMatch(HIDDEN);
    expect((await owner("GET", path())).body.link).toMatchObject({ id: made.body.result.linkId, status: "active" });
    const again = await owner("POST", path(), YES);
    expect([again.status, errorOf(again).details]).toEqual([409, { reason: "already_linked" }]);
    expect(reports).toEqual(Array(3).fill(expect.objectContaining({ kind: "order_buyer", toolkit: "faire", code: "answered" })));
    expect(noIds(reports)).not.toMatch(HIDDEN);
  });

  it("is refused to staff and to another business, and is not there with the links off", async () => {
    const calls = fake.calls.length;
    for (const [method, step, body] of [["GET", ""], ["POST", "/preview", { orderNumber: "ABC123" }], ["POST", "", YES], ["POST", "/end", { linkId: randomUUID() }]] as const) {
      for (const token of [staff.token, getH().b.token]) expect((await owner(method, path(step), body, on, token)).status, `${method} ${step}`).toBe(403);
      expect((await owner(method, path(step), body, linksOff)).status, `${method} ${step}`).toBe(404);
    }
    expect((await owner("POST", path("/preview"), { orderNumber: "ABC123" }, workerOff)).status).toBe(404);
    expect(fake.calls.length).toBe(calls);
  });

  it("reads a worker from before this as a store that does not answer", async () => {
    expect((await owner("POST", path("/preview"), { orderNumber: "ABC123" }, oldWorker)).status).toBe(503);
    expect((await ask(oldWorker)).status).toBe(503);
  });
});

describe("Faire order replies over HTTP (C-44)", () => {
  it("staff draft it; the answer and the worker's log name no buyer and no parcel", async () => {
    const made = await ask(on), out = draftOrderReplyOutputSchema.parse(made.body).result;
    expect([made.status, out.matched, out.orderId]).toEqual([201, true, "bo_abc123"]);
    expect(await bodyOf(out.replyId)).toContain(TRACK);
    expect(noIds(made.body)).not.toMatch(/r_77|Corner Shop|1Z999|@|Ada/);
    expect(noIds(reports)).not.toMatch(HIDDEN);
    expect(reports).toEqual([expect.objectContaining({ kind: "order_lookup", toolkit: "faire", code: "answered" })]);
  });
});

describe("whether an order question can be answered here (C-45)", () => {
  const offer = async (app = on, id = contactId, token = staff.token) => {
    const r = await call(app, "GET", `/v1/inbox/order-replies?contactId=${id}`, { token });
    return [r.status, r.status === 200 ? r.body : null];
  };
  it("follows the switches and the link, for staff, without asking Faire", async () => {
    const calls = fake.calls.length;
    expect(await offer()).toEqual([200, { offered: true }]);
    expect(await offer(linksOff)).toEqual([200, { offered: false }]);
    expect((await owner("POST", path("/end"), { linkId: (await owner("GET", path())).body.link.id })).status).toBe(200);
    expect(await offer()).toEqual([200, { offered: false }]);
    expect(fake.calls.length).toBe(calls);
  });

  it("is no for a customer with no address, and refused for another business and a broken question", async () => {
    const id = (await call(on, "POST", "/v1/crm/contacts",
      { token: getH().a.token, key: randomUUID(), body: { displayName: "Bo", phone: "+12125550142" } })).body.result.contact.id as string;
    expect(await offer(on, id)).toEqual([200, { offered: false }]);
    for (const app of [on, linksOff]) expect((await offer(app, contactId, getH().b.token))[0]).toBe(403);
    expect((await offer(on, "nobody"))[0]).toBe(400);
    expect((await call(on, "GET", "/v1/inbox/order-replies", { token: staff.token })).status).toBe(400);
    expect((await call(on, "GET", `/v1/inbox/order-replies?contactId=${contactId}`, {})).status).toBe(401);
  });
});

describe("the second switch (C-44)", () => {
  it("is off in the worker and the API unless it says exactly `on`, and the started worker keeps it", async () => {
    const ENV = { CONNECTIONS_DATABASE_URL: "postgres://zs_connections@127.0.0.1:1/none", CONNECTIONS_ENV: "preview", CONNECTIONS_CALLBACK_URL: CALLBACK_URL,
      COMPOSIO_API_KEY: ["test", "composio", "k".repeat(20)].join("-"), CONNECTIONS_INTERNAL_SECRET: INTERNAL,
      CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac_shopify", CRON_SECRET: ["test", "cron", "c".repeat(32)].join("-"), ORDER_REPLIES: "on" };
    const parse = (v: string) => parseConnectionsEnv({ ...ENV, ORDER_REPLY_LINKS: v }).worker!;
    expect(["", "off", "on"].map((v) => parse(v).orderReplyLinks)).toEqual([false, false, true]);
    expect(() => parse("true")).toThrow("ORDER_REPLY_LINKS");
    const API = { CONNECTIONS_WORKER_URL: `https://${HOST}`, CONNECTIONS_ENV: "preview", CONNECTIONS_INTERNAL_SECRET: INTERNAL,
      CONNECTIONS_STATE_SECRET: `conn-state-${"e".repeat(32)}`, CONNECTIONS_RETURN_URL: "https://app.haldenrowe.example/account/connections" };
    expect(["", "off", "on"].map((v) => parseConnectionsApiEnv({ ...API, ORDER_REPLY_LINKS: v })?.orderReplyLinks)).toEqual([false, false, true]);
    expect(() => parseConnectionsApiEnv({ ...API, ORDER_REPLY_LINKS: "true" })).toThrow("ORDER_REPLY_LINKS");
    const started = async (v: string) => {
      const app = startConnectionsWorker(parse(v), { clock });
      try {
        return await app.worker!.orderBuyer({ tenantId: randomUUID(), toolkit: "faire", orderNumber: "1" }).then((a) => a.outcome, (e: Error) => e.message);
      } finally { await app.pool.end(); }
    };
    expect([await started("off"), await started("on")]).toEqual(["off", "Database unavailable (connect)"]);
  });
});

describe("db:hosted-order-erase --toolkit faire (C-34)", () => {
  const ENV = { ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres` };
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "zs-order-erase-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  const args = (tenantId: string, who: string[], receipt?: string) => parseHostedOrderEraseArgs(["--tenant", tenantId, "--toolkit", "faire", ...who,
    ...(receipt ? ["--apply", "--backup", "b.dump", "--receipt", join(dir, receipt)] : ["--dry-run"])], ENV);
  const logs: string[] = [];
  const run = (tenantId: string, who: string[], receipt?: string) => runHostedOrderErase(args(tenantId, who, receipt), {
    service: getH().database.servicePool, clock, log: (l) => logs.push(l), logError: (l) => logs.push(l),
    checkBackup: async () => ({ sha256: "0".repeat(64), manifest: { projectRef: FAKE_REF } }) as never });

  it("takes a number as Faire shows it or as its API names it, and refuses the rest without repeating it", () => {
    const id = randomUUID();
    expect(args(id, ["--order", "#ABC123", "--order", "bo_abc124"])).toMatchObject({ toolkit: "faire", customer: { orderIds: ["bo_abc123", "bo_abc124"] } });
    for (const n of ["A-77", "", "x".repeat(41)]) expect(() => args(id, ["--order", n])).toThrow(/^(?!.*A-77).*not an order number of faire/);
    expect(() => parseHostedOrderEraseArgs(["--tenant", id, "--toolkit", "shopify", "--order", "1", "--dry-run"], ENV)).toThrow(/--toolkit is etsy or faire/);
  });

  it("rolls a dry run back, erases the replies and the link once, and keeps the buyer out of the output and the receipt", async () => {
    const tenantId = getH().a.tenantId, { replyId } = await drafted(), who = ["--email", ANN, "--order", "ABC123"];
    const planned = await run(tenantId, who);
    expect(planned).toMatchObject({ links: 1 });
    expect([await bodyOf(replyId), (await owner("GET", path())).body.link?.status]).toEqual([expect.stringContaining(TRACK), "active"]);
    expect(await run(getH().b.tenantId, who, "other.json")).toMatchObject({ replies: 0, links: 0 });
    expect(await run(tenantId, who, "r.json")).toMatchObject({ replies: planned.replies, links: 1 });
    expect(await bodyOf(replyId)).not.toContain(TRACK);
    expect((await owner("GET", path())).body).toEqual({ link: null });
    const text = await readFile(join(dir, "r.json"), "utf8");
    expect(JSON.parse(text)).toMatchObject({ result: "committed", toolkit: "faire", repliesLeft: 0, linksLeft: 0, applied: { links: 1 } });
    for (const said of [text, ...logs]) expect(said).not.toMatch(new RegExp(`${ANN}|${BUYER.name}|r_77|Corner Shop|bo_abc|ABC123|fake-password`));
  });
});
