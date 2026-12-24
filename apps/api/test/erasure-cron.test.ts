// Deletion cron (data-retention.md DR-11, DR-12, DR-17, DR-19): env, route, and a real run with both logins.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cronRoutes } from "../src/delivery/cron.js";
import { parseErasureEnv } from "../src/erasure/config.js";
import { startErasure } from "../src/erasure/start.js";
import { api, CA_CERT, checkBadEnv, checkMissing, CRON_SECRET, cronSuite, REMOTE_SVC } from "./api-test-kit.js";
import { fakeGoTrue } from "./fake-gotrue.js";
import { createApiHarness, NOW, type ApiHarness } from "./helpers.js";

const REF = "abcdefghijklmnopqrst", SERVICE_KEY = `sb_secret_${"k".repeat(20)}`, PATH = "/cron/erasure", authed = { headers: { Authorization: `Bearer ${CRON_SECRET}` } };
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, ERASURE_WORKER: "on", ERASURE_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres",
  ERASURE_SERVICE_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres",
  R2_ENDPOINT: "https://account.r2.cloudflarestorage.com", R2_BUCKET: "zs-sites", R2_ACCESS_KEY_ID: "access-key-id", R2_SECRET_ACCESS_KEY: "secret-access-key-value",
  ZS_TARGET_REF: REF, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
};

describe("parseErasureEnv", () => {
  it("is off by default, and on it needs both databases, pinned", () => {
    expect([parseErasureEnv({}), parseErasureEnv({ ERASURE_WORKER: "off", CRON_SECRET }).runner]).toEqual([{ runner: null, cronSecret: null }, null]);
    expect(parseErasureEnv(BASE)).toEqual({ cronSecret: CRON_SECRET, runner: {
      runtimeDatabaseUrl: BASE.ERASURE_DATABASE_URL, serviceDatabaseUrl: BASE.ERASURE_SERVICE_DATABASE_URL, databaseCaCert: undefined, budgetMs: 10_000,
      r2: { endpoint: BASE.R2_ENDPOINT, bucket: "zs-sites", accessKeyId: "access-key-id", secretAccessKey: "secret-access-key-value" }, projectRef: REF, serviceKey: SERVICE_KEY,
      days: { copies: 90, signUps: 30 } } });
    expect(parseErasureEnv({ ...BASE, ERASURE_COPY_DAYS: "365", ERASURE_SIGN_UP_DAYS: "7" }).runner?.days).toEqual({ copies: 365, signUps: 7 });
    expect(parseErasureEnv({ ...BASE, ERASURE_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT }).runner).toMatchObject({ databaseCaCert: CA_CERT });
    const secrets = ["pw", "secret-access-key-value", SERVICE_KEY];
    checkMissing(parseErasureEnv, BASE, ["ERASURE_DATABASE_URL", "ERASURE_SERVICE_DATABASE_URL", "R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "ZS_TARGET_REF", "SUPABASE_SERVICE_ROLE_KEY"], secrets);
    checkBadEnv(parseErasureEnv, BASE, [
      [{ ERASURE_WORKER: "yes" }, /on or off/], ...["999", "15001", "soon"].map((v) => [{ ERASURE_RUN_BUDGET_MS: v }, /RUN_BUDGET_MS/] as const),
      [{ ERASURE_COPY_DAYS: "29" }, /ERASURE_COPY_DAYS/], [{ ERASURE_SIGN_UP_DAYS: "6" }, /ERASURE_SIGN_UP_DAYS/],
      [{ ERASURE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*ERASURE_DATABASE_URL/],
      [{ ERASURE_SERVICE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*SERVICE_DATABASE_URL/],
      [{ R2_ENDPOINT: "http://r2.example.com" }, /R2_ENDPOINT/], [{ ZS_TARGET_REF: "Other" }, /ZS_TARGET_REF/],
      [{ SUPABASE_SERVICE_ROLE_KEY: "anon-key" }, /not the service_role key of ZS_TARGET_REF/],
    ], secrets.slice(1));
  });
});

describe("GET /cron/erasure", () => {
  cronSuite({ path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion", summary: { firstPasses: 1, finished: 0, stopped: 0, emptied: 3, signUps: 0, retentionErrors: 0, errors: 0, budgetSpent: false } });

  // The worker's clock moves on by days; the owner's session would end on the way, so the API's stands still.
  let h: ApiHarness, now = Date.parse(NOW);
  const clock = { now: () => new Date(now) };
  beforeAll(async () => { h = await createApiHarness({ erasures: true, clock: { now: () => new Date(NOW) } }); });
  afterAll(() => h?.close());
  // Nobody has signed up, unless a test says so.
  const start = (fetch: typeof globalThis.fetch = async () => Response.json({ users: [] }), over: object = {}, time = clock) => {
    const login = (user: string) => { const url = new URL(h.database.url); url.username = user; url.password = ""; return url.href; };
    const env = parseErasureEnv({ ...BASE, ERASURE_DATABASE_URL: login("zs_runtime"), ERASURE_SERVICE_DATABASE_URL: login("zs_service"), ...over });
    return startErasure(env.runner!, { clock: time, generateId: randomUUID, fetch });
  };
  it("deletes the customer that an owner asked for, with both logins, and logs a failed step without a name", async () => {
    const started = await start(), log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = cronRoutes({ cronSecret: CRON_SECRET, runner: started.runner, path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion" });
      const run = async () => (await app.request(PATH, authed)).json(), owner = api(h.app, h.a.token);
      const made = await owner.post("/v1/crm/contacts", { displayName: "Ravel Quill", email: "ravel@example.test" });
      const id = (made.body as { result: { contact: { id: string } } }).result.contact.id, idle = { ran: true, firstPasses: 0, finished: 0, stopped: 0, emptied: 0, signUps: 0, retentionErrors: 0, errors: 0, budgetSpent: false };
      expect((await owner.post(`/v1/contacts/${id}/erasure`)).status).toBe(201);
      expect(await run()).toEqual(idle);
      now += 24 * 3_600_000;
      // Something keeps the customer's row for longer than the worker waits: it says so, by ID and code, and tries again.
      const admin = await h.database.pool.connect();
      try {
        await admin.query("BEGIN; SET LOCAL statement_timeout=0"); await admin.query("SELECT 1 FROM crm_contacts WHERE id=$1 FOR UPDATE", [id]);
        expect(await run()).toEqual({ ...idle, errors: 1 });
      } finally { await admin.query("ROLLBACK"); admin.release(); }
      expect(log.mock.calls).toEqual([["Deletion step failed", { tenantId: h.a.tenantId, requestId: expect.any(String), step: "first_pass", attempts: 1, code: "55P03" }]]);
      now += 2 * 60_000; expect(await run()).toEqual({ ...idle, firstPasses: 1 });
      expect((await owner.get(`/v1/crm/contacts/${id}`)).status).toBe(404);
      now += 15 * 60_000; expect(await run()).toEqual({ ...idle, finished: 1 });
      const actions = ((await owner.get("/v1/actions?limit=5")).body as { items: object[] }).items;
      expect(actions[0]).toMatchObject({ actionType: "customer.erasure.finish", actor: { kind: "system", name: "erasure" }, target: { type: "contact", id }, outcome: "completed" });
      expect(await run()).toEqual(idle);
    } finally { log.mockRestore(); await started.close(); }
  }, 30_000);

  it("deletes a business, with its files in the store and its user at the sign-in service", async () => {
    now = Date.parse(NOW);
    const t = h.b.tenantId, owner = api(h.app, h.b.token), name = (await h.database.pool.query("SELECT name FROM tenants WHERE tenant_id=$1", [t])).rows[0].name as string;
    const files = new Set([`t/${t}/blobs/1`, `t/${t}/blobs/2`]), users = new Map((await h.database.pool.query("SELECT user_id FROM tenant_members WHERE tenant_id=$1", [t])).rows.map((r) => [r.user_id as string, t]));
    const had = users.size;
    const elsewhere = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input)), method = init?.method ?? "GET";
      if (url.host === "account.r2.cloudflarestorage.com") {
        if (method === "DELETE") { files.delete(url.pathname.replace("/zs-sites/", "")); return new Response(null, { status: 204 }); }
        const found = [...files].filter((f) => f.startsWith(url.searchParams.get("prefix")!));
        return new Response(`<ListBucketResult><KeyCount>${found.length}</KeyCount><IsTruncated>false</IsTruncated>${found.map((f) => `<Contents><Key>${f}</Key></Contents>`).join("")}</ListBucketResult>`);
      }
      if (url.pathname.endsWith("/admin/users")) return Response.json({ users: [] });
      const id = url.pathname.split("/").at(-1)!;
      expect([url.origin, users.has(id)]).toEqual([`https://${REF}.supabase.co`, true]);
      if (method === "DELETE") { users.delete(id); return Response.json({}); }
      return Response.json({ id, email: "owner@example.test", app_metadata: { tenant_id: users.get(id) } });
    });
    const started = await start(elsewhere);
    try {
      const app = cronRoutes({ cronSecret: CRON_SECRET, runner: started.runner, path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion" });
      const run = async () => (await app.request(PATH, authed)).json(), idle = { ran: true, firstPasses: 0, finished: 0, stopped: 0, emptied: 0, signUps: 0, retentionErrors: 0, errors: 0, budgetSpent: false };
      expect((await owner.post("/v1/erasures/business", { businessName: name })).status).toBe(201);
      now += 7 * 24 * 3_600_000; expect([await run(), files.size, users.size]).toEqual([{ ...idle, firstPasses: 1 }, 0, had]);
      expect((await owner.get("/v1/crm/contacts")).status).toBe(403);
      now += 15 * 60_000; expect([await run(), users.size]).toEqual([{ ...idle, finished: 1 }, 0]);
      expect((await h.database.pool.query("SELECT action_type FROM actions WHERE tenant_id=$1 ORDER BY created_at DESC, action_type LIMIT 1", [t])).rows).toEqual([{ action_type: "business.erasure.finish" }]);
      expect(await run()).toEqual(idle);
    } finally { await started.close(); }
  }, 30_000);

  it("empties what is old in the time that is left, and removes the users of sign-ups that nobody finished", async () => {
    // Two months on, so that what the tests above left is too young, or empty already.
    now = Date.parse(NOW) + 60 * 24 * 3_600_000;
    const t = h.a.tenantId, auth = fakeGoTrue({ ref: REF, serviceKey: SERVICE_KEY }), day = (n: number) => new Date(now - n * 24 * 3_600_000).toISOString();
    const add = (email: string, o: object, meta: object = {}) => { const id = auth.addUser(email, { origin: "sign_up", ...meta }); Object.assign(auth.users.get(id)!, { created_at: day(31), ...o }); return id; };
    const unused = [add("one@example.test", {}), add("two@example.test", { recovery_sent_at: day(31) })];
    const used = [add("new@example.test", { created_at: day(29) }), add("asked@example.test", { recovery_sent_at: day(1) }), add("back@example.test", { last_sign_in_at: day(31) }),
      add("owner@example.test", {}, { tenant_id: t }), add("team@example.test", {}, { origin: undefined }), add("undated@example.test", { created_at: null })];
    const id = randomUUID(), action = (key: string, at: string) => h.database.pool.query(`INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
      VALUES ($1,$2,$1,'crm.contact.upsert','{"type":"contact","id":"x"}','{"displayName":"Ravel"}',$3,'{}',$4)`, [t, key === "old" ? id : randomUUID(), key, at]);
    await action("old", day(91)); await action("young", day(89));
    // Not with longer periods, and not when the deletions have used up the time of the call.
    const patient = await start(auth.fetch, { ERASURE_COPY_DAYS: "92", ERASURE_SIGN_UP_DAYS: "32" }); let calls = 0;
    const late = await start(auth.fetch, {}, { now: () => new Date(now + 4_000 * calls++) }), none = { firstPasses: 0, finished: 0, stopped: 0, emptied: 0, signUps: 0, retentionErrors: 0, errors: 0 };
    try { expect([await patient.runner.run(), await late.runner.run()]).toMatchObject([none, none]); } finally { await patient.close(); await late.close(); }
    now += 6 * 3_600_000;
    const started = await start(auth.fetch), log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = cronRoutes({ cronSecret: CRON_SECRET, runner: started.runner, path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion" });
      const run = async () => (await app.request(PATH, authed)).json(), idle = { ran: true, firstPasses: 0, finished: 0, stopped: 0, emptied: 0, signUps: 0, retentionErrors: 0, errors: 0, budgetSpent: false };
      expect(await run()).toEqual({ ...idle, emptied: 1, signUps: 2 });
      expect((await h.database.pool.query("SELECT idempotency_key, payload FROM actions WHERE idempotency_key IN ('old','young') ORDER BY 1")).rows)
        .toEqual([{ idempotency_key: "old", payload: { displayName: "[erased]" } }, { idempotency_key: "young", payload: { displayName: "Ravel" } }]);
      expect([[...auth.users.keys()], unused.some((u) => auth.users.has(u))]).toEqual([used, false]);
      // It asks for the list of users every six hours, not with every call.
      const asked = () => auth.requests.filter((r) => /\/admin\/users\?/.test(r.url)).length;
      now += 5 * 3_600_000;
      expect([await run(), asked()]).toEqual([idle, 2]);
      now += 3_600_000; auth.failAll(500);
      expect([await run(), asked(), log.mock.calls]).toEqual([{ ...idle, retentionErrors: 1 }, 3, [["Retention step failed", { step: "sign_ups", code: "AuthAdminError" }]]]);
    } finally { log.mockRestore(); await started.close(); }
  }, 30_000);
});
