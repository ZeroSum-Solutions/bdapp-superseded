// Deletion cron (data-retention.md DR-11, DR-12, DR-19): env, route, and a real run with both logins.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cronRoutes } from "../src/delivery/cron.js";
import { parseErasureEnv } from "../src/erasure/config.js";
import { startErasure } from "../src/erasure/start.js";
import { api, CA_CERT, checkBadEnv, checkMissing, CRON_SECRET, cronSuite, REMOTE_SVC } from "./api-test-kit.js";
import { createApiHarness, NOW, type ApiHarness } from "./helpers.js";

const PATH = "/cron/erasure", authed = { headers: { Authorization: `Bearer ${CRON_SECRET}` } };
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, ERASURE_WORKER: "on", ERASURE_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres",
  ERASURE_SERVICE_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres",
};

describe("parseErasureEnv", () => {
  it("is off by default, and on it needs both databases, pinned", () => {
    expect([parseErasureEnv({}), parseErasureEnv({ ERASURE_WORKER: "off", CRON_SECRET }).runner]).toEqual([{ runner: null, cronSecret: null }, null]);
    expect(parseErasureEnv(BASE)).toEqual({ cronSecret: CRON_SECRET, runner: {
      runtimeDatabaseUrl: BASE.ERASURE_DATABASE_URL, serviceDatabaseUrl: BASE.ERASURE_SERVICE_DATABASE_URL, databaseCaCert: undefined, budgetMs: 10_000 } });
    expect(parseErasureEnv({ ...BASE, ERASURE_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT }).runner).toMatchObject({ databaseCaCert: CA_CERT });
    checkMissing(parseErasureEnv, BASE, ["ERASURE_DATABASE_URL", "ERASURE_SERVICE_DATABASE_URL"], ["pw"]);
    checkBadEnv(parseErasureEnv, BASE, [
      [{ ERASURE_WORKER: "yes" }, /on or off/], ...["999", "15001", "soon"].map((v) => [{ ERASURE_RUN_BUDGET_MS: v }, /RUN_BUDGET_MS/] as const),
      [{ ERASURE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*ERASURE_DATABASE_URL/],
      [{ ERASURE_SERVICE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*SERVICE_DATABASE_URL/],
    ], []);
  });
});

describe("GET /cron/erasure", () => {
  cronSuite({ path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion", summary: { firstPasses: 1, finished: 0, errors: 0, budgetSpent: false } });

  // The worker's clock moves on by days; the owner's session would end on the way, so the API's stands still.
  let h: ApiHarness, now = Date.parse(NOW);
  const clock = { now: () => new Date(now) };
  beforeAll(async () => { h = await createApiHarness({ erasures: true, clock: { now: () => new Date(NOW) } }); });
  afterAll(() => h?.close());
  it("deletes the customer that an owner asked for, with both logins, and logs a failed step without a name", async () => {
    const login = (user: string) => { const url = new URL(h.database.url); url.username = user; url.password = ""; return url.href; };
    const env = parseErasureEnv({ ...BASE, ERASURE_DATABASE_URL: login("zs_runtime"), ERASURE_SERVICE_DATABASE_URL: login("zs_service") });
    const started = await startErasure(env.runner!, { clock, generateId: randomUUID }), log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = cronRoutes({ cronSecret: CRON_SECRET, runner: started.runner, path: PATH, killSwitch: "ERASURE_WORKER", name: "Deletion" });
      const run = async () => (await app.request(PATH, authed)).json(), owner = api(h.app, h.a.token);
      const made = await owner.post("/v1/crm/contacts", { displayName: "Ravel Quill", email: "ravel@example.test" });
      const id = (made.body as { result: { contact: { id: string } } }).result.contact.id, idle = { ran: true, firstPasses: 0, finished: 0, errors: 0, budgetSpent: false };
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
});
