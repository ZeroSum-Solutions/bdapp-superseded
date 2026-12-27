// Approval alerts cron (approvals.md A-19): env, route, and a real run against a fake push service.
import { createECDH, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { approvalOutputSchema } from "@zs/contracts";
import { cronRoutes } from "../src/delivery/cron.js";
import { parseApprovalAlertsEnv } from "../src/approval-alerts/config.js";
import { startApprovalAlerts } from "../src/approval-alerts/start.js";
import { createFakeExpo } from "../../../packages/core/test/fake-expo.js";
import { createFakePushService } from "../../../packages/core/test/fake-push-service.js";
import { api, CA_CERT, checkBadEnv, checkMissing, CRON_SECRET, cronSuite, REMOTE_SVC } from "./api-test-kit.js";
import { createApiHarness, NOW, signedInMember, type ApiHarness } from "./helpers.js";

const PATH = "/cron/approval-alerts", authed = { headers: { Authorization: `Bearer ${CRON_SECRET}` } };
const makePair = () => {
  const d = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }).d!, pair = createECDH("prime256v1");
  pair.setPrivateKey(d, "base64url");
  return { publicKey: pair.getPublicKey("base64url"), privateKey: d };
};
const pair = makePair(), other = makePair();
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, APPROVAL_ALERTS_WORKER: "on", APPROVAL_ALERTS_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres",
  APPROVAL_ALERTS_SERVICE_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres", WEB_PUSH_PUBLIC_KEY: pair.publicKey,
  WEB_PUSH_PRIVATE_KEY: pair.privateKey, WEB_PUSH_CONTACT: "mailto:ops@example.com",
};

describe("parseApprovalAlertsEnv", () => {
  it("is off by default, and on it needs a matching key pair and pinned databases", () => {
    expect([parseApprovalAlertsEnv({}), parseApprovalAlertsEnv({ APPROVAL_ALERTS_WORKER: "off", CRON_SECRET }).runner]).toEqual([{ runner: null, cronSecret: null }, null]);
    expect(parseApprovalAlertsEnv(BASE)).toEqual({ cronSecret: CRON_SECRET, runner: {
      runtimeDatabaseUrl: BASE.APPROVAL_ALERTS_DATABASE_URL, serviceDatabaseUrl: BASE.APPROVAL_ALERTS_SERVICE_DATABASE_URL, databaseCaCert: undefined,
      keys: { ...pair, contact: "mailto:ops@example.com" }, budgetMs: 15_000, app: null } });
    expect([{}, { EXPO_PUSH_ACCESS_TOKEN: "expo-access-token" }].map((v) => parseApprovalAlertsEnv({ ...BASE, APP_ALERTS: "on", ...v }).runner!.app))
      .toEqual([{}, { accessToken: "expo-access-token" }]);
    expect(parseApprovalAlertsEnv({ ...BASE, WEB_PUSH_CONTACT: "https://example.com/contact", APPROVAL_ALERTS_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT }).runner)
      .toMatchObject({ databaseCaCert: CA_CERT });
    checkMissing(parseApprovalAlertsEnv, BASE, ["APPROVAL_ALERTS_DATABASE_URL", "APPROVAL_ALERTS_SERVICE_DATABASE_URL", "WEB_PUSH_PUBLIC_KEY",
      "WEB_PUSH_PRIVATE_KEY", "WEB_PUSH_CONTACT"], [pair.privateKey]);
    const none = { WEB_PUSH_PUBLIC_KEY: undefined, WEB_PUSH_PRIVATE_KEY: undefined, WEB_PUSH_CONTACT: undefined };
    expect(parseApprovalAlertsEnv({ ...BASE, ...none, APP_ALERTS: "on" }).runner).toMatchObject({ keys: null, app: {} });
    checkBadEnv(parseApprovalAlertsEnv, BASE, [
      [{ APPROVAL_ALERTS_WORKER: "yes" }, /on or off/], [{ WEB_PUSH_PRIVATE_KEY: other.privateKey }, /not the private half/],
      [{ WEB_PUSH_PRIVATE_KEY: "short" }, /not the private half/], [{ WEB_PUSH_CONTACT: "ops@example.com" }, /WEB_PUSH_CONTACT/],
      ...["9999", "20001", "soon"].map((v) => [{ APPROVAL_ALERTS_RUN_BUDGET_MS: v }, /RUN_BUDGET_MS/] as const),
      [none, /WEB_PUSH_PUBLIC_KEY.*APP_ALERTS must be on/], [{ WEB_PUSH_CONTACT: undefined, APP_ALERTS: "on" }, /WEB_PUSH_CONTACT missing/],
      [{ APP_ALERTS: "yes" }, /APP_ALERTS/], [{ APP_ALERTS: "on", EXPO_PUSH_ACCESS_TOKEN: "a b" }, /EXPO_PUSH_ACCESS_TOKEN/],
      [{ APPROVAL_ALERTS_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*APPROVAL_ALERTS_DATABASE_URL/],
      [{ APPROVAL_ALERTS_SERVICE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*SERVICE_DATABASE_URL/],
    ], [pair.privateKey, other.privateKey]);
  });
});

describe("GET /cron/approval-alerts", () => {
  cronSuite({ path: PATH, killSwitch: "APPROVAL_ALERTS_WORKER", name: "Approval alerts",
    summary: { tenants: 1, sent: 1, gone: 0, refused: 0, unknown: 0, delivered: 0, undelivered: 0, errors: 0, budgetSpent: false } });

  let h: ApiHarness, now = Date.parse(NOW);
  const clock = { now: () => new Date(now) };
  beforeAll(async () => { h = await createApiHarness({ clock, alerts: { publicKey: pair.publicKey, app: true } }); });
  afterAll(() => h?.close());
  it("sends the alert of a request that an owner's phone waits for, with both logins, and logs no address", async () => {
    const service = createFakePushService(pair.publicKey, clock), phone = service.phone(), log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = (user: string) => { const url = new URL(h.database.url); url.username = user; url.password = ""; return url.href; };
    const env = parseApprovalAlertsEnv({ ...BASE, APPROVAL_ALERTS_DATABASE_URL: login("zs_runtime"), APPROVAL_ALERTS_SERVICE_DATABASE_URL: login("zs_service") });
    const started = await startApprovalAlerts(env.runner!, { clock, fetch: service.fetch });
    try {
      const app = cronRoutes({ cronSecret: CRON_SECRET, runner: started.runner, path: PATH, killSwitch: "APPROVAL_ALERTS_WORKER", name: "Approval alerts" });
      const run = async () => (await app.request(PATH, authed)).json();
      const owner = api(h.app, h.a.token), staff = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "staff")).token), bookingId = randomUUID();
      expect((await owner.post("/v1/alerts/devices", phone)).status).toBe(201);
      const asked = await staff.post("/v1/approvals", { summary: "Book Ada", action: { actionType: "booking.create", target: { type: "booking", id: bookingId },
        payload: { bookingId, resourceId: h.a.resourceId, startsAt: "2026-10-19T09:00:00.000Z" } } });
      const approvalId = approvalOutputSchema.parse(asked.body).result.id;
      service.next.push(429);
      expect(await run()).toMatchObject({ ran: true, tenants: 1, refused: 1, sent: 0 });
      expect(JSON.stringify(log.mock.calls)).toContain('"status":429');
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/https|fcm/);
      now += 5 * 60_000;
      expect(await run()).toEqual({ ran: true, tenants: 1, sent: 1, gone: 0, refused: 0, unknown: 0, delivered: 0, undelivered: 0, errors: 0, budgetSpent: false });
      expect(service.received.map((r) => [r.phone, r.message])).toEqual([[phone.endpoint, { count: 1, approvalId }]]);
      expect(await run()).toMatchObject({ tenants: 0, sent: 0 });
    } finally { log.mockRestore(); await started.close(); }
  });

  it("sends to a phone with the owner app through Expo, asks for the receipt, and logs no token", async () => {
    const expo = createFakeExpo(clock), token = expo.phone(), log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = (user: string) => { const url = new URL(h.database.url); url.username = user; url.password = ""; return url.href; };
    const env = parseApprovalAlertsEnv({ ...BASE, APP_ALERTS: "on", APPROVAL_ALERTS_DATABASE_URL: login("zs_runtime"), APPROVAL_ALERTS_SERVICE_DATABASE_URL: login("zs_service") });
    const started = await startApprovalAlerts(env.runner!, { clock, fetch: expo.fetch });
    try {
      now += 60_000;
      const owner = api(h.app, h.b.token);
      const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.b.tenantId, "staff")).token);
      const ask = async (bookingId: string, startsAt: string) => approvalOutputSchema.parse((await staff.post("/v1/approvals", { summary: "Book Ada",
        action: { actionType: "booking.create", target: { type: "booking", id: bookingId }, payload: { bookingId, resourceId: h.b.resourceId, startsAt } } })).body).result.id;
      expect((await owner.post("/v1/alerts/devices", { token })).status).toBe(201);
      const approvalId = await ask(randomUUID(), "2026-10-19T09:00:00.000Z");
      expect(await started.runner.run()).toMatchObject({ sent: 1, errors: 0 });
      expect(expo.received.map((r) => [r.to, r.data])).toEqual([[token, { count: 1, approvalId }]]);
      expo.failReceipt("InvalidCredentials"); now += 15 * 60_000;
      await ask(randomUUID(), "2026-10-19T11:00:00.000Z"); // Sends and receipts share the runner's connections.
      expect(await started.runner.run()).toMatchObject({ sent: 1, undelivered: 1, delivered: 0, errors: 0 });
      expect(JSON.stringify(log.mock.calls)).toContain("InvalidCredentials");
      expect(JSON.stringify(log.mock.calls)).not.toContain(token.slice(18, -1));
    } finally { log.mockRestore(); await started.close(); }
  });
});
