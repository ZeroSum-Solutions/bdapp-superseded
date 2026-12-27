// One-time order codes end to end (connections.md C-46): API, signed port, worker, a fake Etsy and a fake mail service.
// Every buyer is synthetic.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONNECT_ATTEMPT_HEADER as ATT, CONNECT_BROWSER_KEY_HEADER as BRK, CONNECT_GRANT_HEADER as GRT, draftOrderReplyOutputSchema, sendOrderCodeOutputSchema } from "@zs/contracts";
import { browserBindingFor, createHttpConnectorPort, createLocalStubSessionCheck, createOauthWorker, createOrderCodes, type CodeMail, type ConnectionsWorkerReport } from "@zs/core";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { parseConnectionsApiEnv } from "../src/connections/api-env.js";
import { parseConnectionsEnv } from "../src/connections/config.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { api } from "./api-test-kit.js";
import { call, clock, errorOf, NOW, ORIGIN, rows, SECRET, signedInMember, useHarness, type MemberSetup } from "./setup/t11-helpers.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "../../../packages/core/test/connections/fake-oauth.js";
import { CALLBACK_URL, makeClock, makeWorker, NATIVE_TIER_STUB } from "../../../packages/core/test/connections/harness.js";
import { parseSealKeys } from "../../../packages/core/src/shopify/seal.js";

const HOST = "worker.haldenrowe.example", INTERNAL = ["conn", "internal", "f".repeat(32)].join("-");
const BROWSER = randomBytes(32).toString("base64url"), PATH = "/v1/inbox/order-replies", CODES = "/v1/inbox/order-codes";
const KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" });
const fake = new FakeOauth(), reports: ConnectionsWorkerReport[] = [], mails: CodeMail[] = [];
let staff: MemberSetup, on: App, workerOff: App, apiOff: App, contactId: string;

const getH = useHarness({ clock }, async (h) => {
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
}, 120_000);

/** The API and the worker as two apps, with only the signed request between them. */
const build = (o: { worker?: boolean; api?: boolean } = {}): App => {
  const h = getH(), time = makeClock(Date.parse(NOW));
  const oauth = createOauthWorker({
    service: (work) => asService(h.database.servicePool, work), newId: randomUUID, clock: time, sleep: async () => undefined, fetch: fake.fetch,
    report: (e) => { reports.push(e); }, config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL },
  });
  const codes = createOrderCodes({ service: (work) => asService(h.database.servicePool, work), clock: time, key: Buffer.alloc(32, 5),
    report: (e) => { reports.push(e); }, mail: async (m) => { mails.push(m); return { status: "accepted", providerMessageId: "m1" }; } });
  const worker = connectionsInternalRoutes({
    worker: makeWorker(h.database, new FakeComposio(), time, {}, reports, NATIVE_TIER_STUB, oauth, true, undefined, o.worker === false ? undefined : codes), native: null,
    env: "preview", secrets: { current: INTERNAL }, clock });
  return createApp({
    verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock), clock,
    db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    connections: { connector: createHttpConnectorPort({ workerUrl: `https://${HOST}`, env: "preview", secrets: { current: INTERNAL }, clock,
      fetch: async (i, init) => worker.request(String(i), init) }),
    stateSecrets: { current: "s".repeat(40) }, returnUrl: "https://app.haldenrowe.example/account/connections",
    limiter: { take: async () => ({ ok: true as const }) }, orderReplies: true, orderReplyCodes: o.api !== false, oauthToolkits: ["etsy"] },
  });
};
const connectEtsy = async () => {
  const owner = api(on, getH().a.token), CP = "/v1/connections";
  const begun = await owner.post(`${CP}/etsy/connect`, { browserBinding: browserBindingFor(BROWSER) }, { key: null });
  const code = fake.consent((begun.body as { authorizeUrl: string }).authorizeUrl);
  const back = await on.request(`/oauth/connections/callback?${new URLSearchParams({ ...code })}`,
    { headers: { [ATT]: begun.headers.get(ATT)!, [BRK]: BROWSER } });
  const headers = { [GRT]: back.headers.get(GRT)! }, pending = await owner.req("GET", `${CP}/pending`, { headers });
  const done = await owner.req("POST", `${CP}/confirm`, { headers, body: { grantId: (pending.body as { grantId: string }).grantId } });
  expect(done.body).toMatchObject({ toolkit: "etsy", status: "active" });
};
const customer = async (email: string) => (await call(on, "POST", "/v1/crm/contacts",
  { token: getH().a.token, key: randomUUID(), body: { displayName: "Guest", email } })).body.result.contact.id as string;
const send = (to: App, token = getH().a.token, orderNumber = "#4001") => call(to, "POST", CODES, { token, key: randomUUID(), body: { contactId, orderNumber } });
const use = (to: App, codeId: string, code: string) =>
  call(to, "POST", PATH, { token: staff.token, key: randomUUID(), body: { contactId, orderNumber: "4001", codeId, code } });
const codeIn = (m: CodeMail | undefined) => /code: (\d{4} \d{4})/.exec(m!.text)![1]!;

beforeAll(async () => {
  [on, workerOff, apiOff] = [build(), build({ worker: false }), build({ api: false })];
  await connectEtsy(); contactId = await customer("ada.work@example.com");
});
beforeEach(() => { fake.clearOverrides(); reports.length = 0; mails.length = 0; });

describe("one-time order codes over HTTP (C-46)", () => {
  it("an owner has one sent, staff type it in, and the order is drafted; neither answer names the buyer", async () => {
    const made = await send(on), { codeId } = sendOrderCodeOutputSchema.parse(made.body).result, code = codeIn(mails[0]);
    expect([made.status, mails.map((m) => m.to)]).toEqual([201, [BUYER.email]]);
    const wrong = await use(on, codeId, code.startsWith("0") ? "1111 1111" : "0000-0000");
    expect([wrong.status, errorOf(wrong).details]).toEqual([409, { reason: "code_not_confirmed" }]);
    const used = await use(on, codeId, ` ${code.replace(" ", "-")} `), out = draftOrderReplyOutputSchema.parse(used.body).result;
    expect([used.status, out.matched, out.orderId]).toEqual([201, true, "4001"]);
    expect((await rows<{ body: string }>(getH(), "SELECT body FROM inbox_replies WHERE id=$1", [out.replyId]))[0]!.body).toContain("9400100");
    for (const said of [JSON.stringify([made.body, wrong.body, used.body]), JSON.stringify(reports)]) {
      expect(said).not.toContain(BUYER.email); expect(said).not.toContain(code.replace(" ", ""));
    }
  });

  it("is an owner's route, off without either switch, and says nothing about a number that is no order", async () => {
    expect((await send(on, staff.token)).status).toBe(403);
    expect((await send(apiOff)).status).toBe(404);
    expect((await use(apiOff, randomUUID(), "12345678")).status).toBe(404);
    expect((await send(workerOff)).status).toBe(404);
    const none = await send(on, undefined, "4002");
    expect([none.status, sendOrderCodeOutputSchema.safeParse(none.body).success, mails]).toEqual([201, true, []]);
  });
});

describe("the switch (C-46)", () => {
  const base = { CONNECTIONS_DATABASE_URL: "postgres://zs_connections@127.0.0.1:1/none", CONNECTIONS_ENV: "preview", CONNECTIONS_CALLBACK_URL: CALLBACK_URL,
    COMPOSIO_API_KEY: ["test", "composio", "k".repeat(20)].join("-"), CONNECTIONS_INTERNAL_SECRET: INTERNAL,
    CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac_shopify", CRON_SECRET: ["test", "cron", "c".repeat(32)].join("-"), ORDER_REPLIES: "on" };
  const KEY = Buffer.alloc(32, 5).toString("base64");
  const vars = { ...base, ORDER_REPLY_CODES: "on", ORDER_CODE_KEY: KEY, RESEND_API_KEY: ["re", "fake", "k".repeat(20)].join("_"), RESEND_FROM: "Hub <hub@example.com>" };
  const codes = (over: Record<string, string>) => parseConnectionsEnv({ ...vars, ...over }).worker!.orderCodes;

  it("turns codes on in the worker only when it says exactly `on`, with order replies, and with all that a code needs", () => {
    expect(Buffer.from(codes({})!.key).toString("base64")).toBe(KEY);
    expect(codes({ RESEND_BASE_URL: "https://mail.example.com" })!.resend.baseUrl).toBe("https://mail.example.com");
    for (const off of [{ ORDER_REPLY_CODES: "off" }, { ORDER_REPLY_CODES: "" }, { ORDER_REPLIES: "off" }]) expect(codes(off)).toBeNull();
    for (const name of ["ORDER_CODE_KEY", "RESEND_API_KEY", "RESEND_FROM"]) expect(() => codes({ [name]: "" }), name).toThrow(name);
    expect(() => codes({ ORDER_REPLY_CODES: "true" })).toThrow("ORDER_REPLY_CODES");
    const short = Buffer.alloc(16, 5).toString("base64");
    expect(() => codes({ ORDER_CODE_KEY: short })).toThrow("ORDER_CODE_KEY");
    try { codes({ ORDER_CODE_KEY: short }); } catch (e) { expect(String(e)).not.toContain(short); }
  });

  it("is its own switch in the API", () => {
    const API = { CONNECTIONS_WORKER_URL: `https://${HOST}`, CONNECTIONS_ENV: "preview", CONNECTIONS_INTERNAL_SECRET: INTERNAL,
      CONNECTIONS_STATE_SECRET: `conn-state-${"e".repeat(32)}`, CONNECTIONS_RETURN_URL: "https://app.haldenrowe.example/account/connections" };
    expect(["", "off", "on"].map((v) => parseConnectionsApiEnv({ ...API, ORDER_REPLY_CODES: v })?.orderReplyCodes)).toEqual([false, false, true]);
    expect(() => parseConnectionsApiEnv({ ...API, ORDER_REPLY_CODES: "true" })).toThrow("ORDER_REPLY_CODES");
  });
});
