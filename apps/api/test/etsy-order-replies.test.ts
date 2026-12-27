// Etsy order replies end to end (connections.md C-32, C-34, C-43): API, signed port, worker, a fake Etsy, and the
// operator's erasure (db:hosted-order-erase). Every buyer is synthetic.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONNECT_ATTEMPT_HEADER as ATT, CONNECT_BROWSER_KEY_HEADER as BRK, CONNECT_GRANT_HEADER as GRT, draftOrderReplyOutputSchema } from "@zs/contracts";
import { browserBindingFor, createHttpConnectorPort, createLocalStubSessionCheck, createOauthWorker, type ConnectionsWorkerReport } from "@zs/core";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { parseConnectionsEnv } from "../src/connections/config.js";
import { connectionsInternalRoutes } from "../src/connections/internal.js";
import { startConnectionsWorker } from "../src/connections/start.js";
import { parseHostedOrderEraseArgs, runHostedOrderErase } from "../src/hosted-order-erase.js";
import { api, checkBadEnv } from "./api-test-kit.js";
import { FAKE_REF } from "./fake-gotrue.js";
import { call, clock, errorOf, NOW, ORIGIN, rows, SECRET, signedInMember, useHarness, type MemberSetup } from "./setup/t11-helpers.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
import { BUYER, FakeOauth, OAUTH_CLIENTS } from "../../../packages/core/test/connections/fake-oauth.js";
import { CALLBACK_URL, makeClock, makeWorker, NATIVE_TIER_STUB } from "../../../packages/core/test/connections/harness.js";
import { parseSealKeys } from "../../../packages/core/src/shopify/seal.js";

const HOST = "worker.haldenrowe.example", INTERNAL = ["conn", "internal", "f".repeat(32)].join("-"), TRACK = "9400100";
const BROWSER = randomBytes(32).toString("base64url"), PATH = "/v1/inbox/order-replies";
const KEYS = parseSealKeys({ current: Buffer.alloc(32, 7).toString("base64"), currentId: "k1" });
const fake = new FakeOauth(), reports: ConnectionsWorkerReport[] = [];
let staff: MemberSetup, on: App, workerOff: App, unsigned: App, contactId: string;

const getH = useHarness({ clock }, async (h) => {
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
}, 120_000);

/** The API and the worker as two apps, with only the signed request between them. */
const build = (orderReplies: boolean, apiSecret = INTERNAL): App => {
  const h = getH(), time = makeClock(Date.parse(NOW));
  const oauth = createOauthWorker({
    service: (work) => asService(h.database.servicePool, work), newId: randomUUID, clock: time, sleep: async () => undefined, fetch: fake.fetch,
    report: (e) => { reports.push(e); }, config: { clients: OAUTH_CLIENTS, sealKeys: KEYS, callbackUrl: CALLBACK_URL },
  });
  const worker = connectionsInternalRoutes({
    worker: makeWorker(h.database, new FakeComposio(), time, {}, reports, NATIVE_TIER_STUB, oauth, orderReplies), native: null,
    env: "preview", secrets: { current: INTERNAL }, clock });
  return createApp({
    verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock), clock,
    db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    connections: { connector: createHttpConnectorPort({ workerUrl: `https://${HOST}`, env: "preview", secrets: { current: apiSecret }, clock,
      fetch: async (i, init) => worker.request(String(i), init) }),
    stateSecrets: { current: "s".repeat(40) }, returnUrl: "https://app.haldenrowe.example/account/connections",
    limiter: { take: async () => ({ ok: true as const }) }, orderReplies: true, oauthToolkits: ["etsy"] },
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
const ask = (to: App, id = contactId, orderNumber = "#4001") =>
  call(to, "POST", PATH, { token: staff.token, key: randomUUID(), body: { contactId: id, orderNumber } });
const bodyOf = async (id: string) => (await rows<{ body: string }>(getH(), "SELECT body FROM inbox_replies WHERE id=$1", [id]))[0]!.body;
const draft = async () => draftOrderReplyOutputSchema.parse((await ask(on)).body).result;

beforeAll(async () => {
  [on, workerOff, unsigned] = [build(true), build(false), build(true, "x".repeat(40))];
  await connectEtsy(); contactId = await customer(BUYER.email);
});
beforeEach(() => { fake.clearOverrides(); reports.length = 0; });

describe("Etsy order replies over HTTP (C-43)", () => {
  it("staff draft it from the shop's own order; the answer, and the worker's log, name no buyer and no parcel", async () => {
    const made = await ask(on), out = draftOrderReplyOutputSchema.parse(made.body).result;
    expect([made.status, out.matched, out.orderId]).toEqual([201, true, "4001"]);
    expect(await bodyOf(out.replyId)).toContain(TRACK);
    for (const said of [JSON.stringify(made.body), JSON.stringify(reports)]) expect(said).not.toMatch(/@|9400100|4001"?,"email|Ada/);
    expect(reports).toEqual([expect.objectContaining({ kind: "order_lookup", toolkit: "etsy", code: "answered" })]);
  });

  it("answers another buyer's order and an unknown number alike", async () => {
    const stranger = await customer(`mallory.${randomUUID().slice(0, 8)}@example.com`), texts: string[] = [];
    for (const n of ["4001", "4002"]) {
      const res = await ask(on, stranger, n);
      expect([res.status, res.body.result]).toMatchObject([201, { matched: false, connectionId: null, orderId: null }]);
      texts.push(await bodyOf(res.body.result.replyId));
    }
    expect(texts[0]).toBe(texts[1]);
    expect(reports).toEqual(Array(2).fill(expect.objectContaining({ kind: "order_lookup", code: "answered" })));
  });

  it("asks nobody and writes nothing when the worker is off or does not know the sender, and says why Etsy refused", async () => {
    const drafts = async () => (await rows(getH(), "SELECT 1 FROM inbox_replies")).length, before = await drafts(), calls = fake.calls.length;
    expect((await ask(workerOff)).status).toBe(404);
    expect((await ask(unsigned)).status).toBe(503);
    expect(fake.calls.length).toBe(calls);
    fake.override({ step: "read", status: 403, times: 9 });
    const refused = await ask(on);
    expect([refused.status, errorOf(refused).details]).toEqual([409, { reason: "order_access_denied" }]);
    expect(await drafts()).toBe(before);
  });
});

describe("the switch on the connections worker (C-43)", () => {
  it("is off unless it says exactly `on`, and the started worker keeps it", async () => {
    const ENV = { CONNECTIONS_DATABASE_URL: "postgres://zs_connections@127.0.0.1:1/none", CONNECTIONS_ENV: "preview", CONNECTIONS_CALLBACK_URL: CALLBACK_URL,
      COMPOSIO_API_KEY: ["test", "composio", "k".repeat(20)].join("-"), CONNECTIONS_INTERNAL_SECRET: INTERNAL,
      CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: "ac_shopify", CRON_SECRET: ["test", "cron", "c".repeat(32)].join("-") };
    const parse = (v?: string) => parseConnectionsEnv({ ...ENV, ...(v === undefined ? {} : { ORDER_REPLIES: v }) }).worker!;
    expect([undefined, "", "off", "on"].map((v) => parse(v).orderReplies)).toEqual([false, false, false, true]);
    expect(() => parse("true")).toThrow("ORDER_REPLIES");
    const started = async (v?: string) => {
      const app = startConnectionsWorker(parse(v), { clock });
      try {
        return await app.worker!.orderLookup({ tenantId: randomUUID(), toolkit: "etsy", orderNumber: "1", replyEmail: BUYER.email })
          .then((a) => a.outcome, (e: Error) => e.message);
      } finally { await app.pool.end(); }
    };
    // On goes to the database, and none listens here.
    expect([await started(), await started("on")]).toEqual(["off", "Database unavailable (connect)"]);
  });
});

describe("db:hosted-order-erase (C-34)", () => {
  const ENV = { ZS_TARGET_REF: FAKE_REF, SERVICE_DATABASE_URL: `postgres://postgres.${FAKE_REF}:fake-password@aws-0-us-east-1.pooler.supabase.com:5432/postgres` };
  const id = randomUUID(), T = ["--tenant", id], dry = "--dry-run", bak = join(tmpdir(), "zs-fake-backup.dump");
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "zs-order-erase-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  const receiptOf = async (name: string) => { const text = await readFile(join(dir, name), "utf8"); return { text, json: JSON.parse(text) as unknown }; };
  const run = (tenantId: string, who: string[], receipt?: string, backupFails = false, service = getH().database.servicePool) => {
    const logs: string[] = [], mode = receipt ? ["--apply", "--backup", bak, "--receipt", join(dir, receipt)] : [dry];
    const done = runHostedOrderErase(parseHostedOrderEraseArgs(["--tenant", tenantId, ...who, ...mode], ENV), {
      service, clock, log: (l) => logs.push(l), logError: (l) => logs.push(l),
      checkBackup: async () => {
        if (backupFails) throw new Error("Refusing to apply: the backup is of another project");
        return { sha256: "0".repeat(64), manifest: { projectRef: FAKE_REF } } as never;
      },
    });
    return { done, logs };
  };

  it("takes a tenant and an address or order numbers, and refuses anything else without repeating it", () => {
    expect(parseHostedOrderEraseArgs([...T, "--email", " Ada@Example.com ", "--order", "#4001", "--order", "4002", dry], ENV)).toMatchObject({
      tenantId: id, customer: { email: "ada@example.com", orderIds: ["4001", "4002"] }, mode: { mode: "dry-run" }, target: { projectRef: FAKE_REF } });
    for (const [argv, re] of [
      [["--email", BUYER.email, dry], /--tenant <uuid>/], [["--tenant", "x", "--email", BUYER.email, dry], /--tenant <uuid>/],
      [[...T, dry], /--email <address>, --order/], [[...T, "--email", "", dry], /not an email/], [[...T, "--email", "ada-at-home", dry], /not an email/],
      [[...T, "--order", "", dry], /not an order number of etsy/], [[...T, "--order", "A-77", dry], /not an order number of etsy/],
      [[...T, "--order", "4001", "--order", "0", dry], /not an order number of etsy/],
      [[...T, "4002", dry], /an argument is unknown/], [[...T, "--mail", BUYER.email, dry], /an argument is unknown/], [[...T, "--mail=ada@example.com", dry], /an argument is unknown/],
      [[...T, dry, "--order"], /an argument is unknown/],
      [[...T, "--order", "4001"], /exactly one of --dry-run or --apply/], [[...T, "--order", "4001", "--apply", "--receipt", "r"], /--backup <file>/],
    ] as const) {
      let said = "";
      try { parseHostedOrderEraseArgs(argv, ENV); } catch (e) { said = (e as Error).message; }
      expect(said).toMatch(re); expect(said).not.toMatch(/ada-at-home|A-77|ada@|4002/);
    }
    checkBadEnv((e) => parseHostedOrderEraseArgs([...T, "--order", "1", dry], e), ENV, [
      [{ SERVICE_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/zs_dev" }, /Supabase pooler host/], [{ ZS_TARGET_REF: "" }, /ZS_TARGET_REF/]]);
  });

  it("rolls a dry run back, erases once after the backup check, and keeps the buyer out of the output and the receipt", async () => {
    const tenantId = getH().a.tenantId, { replyId } = await draft(), who = ["--email", BUYER.email, "--order", "4001"];
    const tried = run(tenantId, who), planned = (await tried.done).replies;
    expect(planned).toBeGreaterThan(0);
    expect(await bodyOf(replyId)).toContain(TRACK);

    const bad = run(tenantId, who, "bad.json", true);
    await expect(bad.done).rejects.toThrow(/another project/);
    expect([await bodyOf(replyId), (await receiptOf("bad.json")).json]).toEqual(
      [expect.stringContaining(TRACK), expect.objectContaining({ result: "failed", failedPhase: "backup-check", committed: false })]);

    const real = run(tenantId, who, "r.json");
    expect(await real.done).toMatchObject({ tenantId, replies: planned });
    expect(await bodyOf(replyId)).not.toContain(TRACK);
    const receipt = await receiptOf("r.json");
    expect(receipt.json).toMatchObject({ result: "committed", committed: true, tenantId, applied: { replies: planned }, repliesLeft: 0 });
    for (const said of [receipt.text, ...tried.logs, ...bad.logs, ...real.logs]) expect(said).not.toMatch(/ada@|"#?4001"|9400100|fake-password/);

    expect(await run(tenantId, who, "again.json").done).toMatchObject({ replies: 0, shops: 1 });
    // No reply was left, but the shop's mark moved, and that is a change.
    expect((await receiptOf("again.json")).json).toMatchObject({ result: "committed", committed: true, repliesLeft: 0 });
  });

  it("does not claim to know what a failed write did, and says what is left", async () => {
    const tenantId = getH().a.tenantId, { replyId } = await draft(), who = ["--email", BUYER.email], pool = getH().database.servicePool;
    /** The nth transaction loses its answer: before the commit, or just after it. */
    const failing = (nth: number, commits: boolean | "down") => {
      let seen = 0;
      return new Proxy(pool, { get: (t, k) => k !== "connect" ? Reflect.get(t, k) as unknown : async () => {
        const c = await t.connect(); if ((seen += 1) !== nth) return c;
        if (commits === "down") { c.release(); throw new Error("connect ECONNREFUSED"); }
        return new Proxy(c, { get: (x, f) => {
          const v = Reflect.get(x, f) as unknown;
          if (f !== "query") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(x) : v;
          return async (...a: unknown[]) => {
            const sql = typeof a[0] === "string" ? a[0] : (a[0] as { text: string }).text;
            if (!/^commit/i.test(sql)) return (x.query as (...b: unknown[]) => unknown)(...a);
            await x.query(commits ? "COMMIT" : "ROLLBACK");
            throw new Error("Connection terminated unexpectedly");
          };
        } });
      } });
    };
    const lost = async (name: string, commits: boolean) => {
      await expect(run(tenantId, who, name, false, failing(2, commits)).done).rejects.toThrow();
      return (await receiptOf(name)).json;
    };
    expect(await lost("before.json", false)).toMatchObject({ result: "failed", failedPhase: "apply", committed: "unknown", repliesLeft: 1 });
    expect(await bodyOf(replyId)).toContain(TRACK);
    expect(await lost("after.json", true)).toMatchObject({ result: "failed", failedPhase: "apply", committed: "unknown", repliesLeft: 0 });
    expect(await bodyOf(replyId)).not.toContain(TRACK);
    // The check afterwards cannot read: what was written stays written.
    const again = await draft();
    await expect(run(tenantId, who, "verify.json", false, failing(3, "down")).done).rejects.toThrow();
    expect((await receiptOf("verify.json")).json).toMatchObject(
      { result: "failed", failedPhase: "verify", committed: true, repliesLeft: expect.stringContaining("unreadable: ") as string });
    expect(await bodyOf(again.replyId)).not.toContain(TRACK);
  });

  it("touches one tenant only, and refuses one that does not exist", async () => {
    const { replyId } = await draft();
    expect(await run(getH().b.tenantId, ["--order", "4001"], "other.json").done).toMatchObject({ replies: 0 });
    expect(await bodyOf(replyId)).toContain(TRACK);
    await expect(run(id, ["--order", "4001"]).done).rejects.toThrow(/does not exist/);
  });
});
