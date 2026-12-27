// approvals.md A-21: alerts in the owner app, through a fake of Expo's service, under zs_runtime.
import { createECDH, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAlertWorker, createExpoPush, createPushSender, createSession, type AlertReport } from "../src/index.js";
import { HOUR, expectErr, openTwoTenant, uid } from "./edge-helpers.js";
import { createFakeExpo, type FakeExpo } from "./fake-expo.js";
import { createFakePushService, type FakePushService } from "./fake-push-service.js";

const START = Date.parse("2026-12-27T08:00:00.000Z"), GAP = 5 * 60_000, WAIT = 15 * 60_000;
const privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }).d!;
const pair = createECDH("prime256v1"); pair.setPrivateKey(privateKey, "base64url");
const keys = { publicKey: pair.getPublicKey("base64url"), privateKey, contact: "mailto:ops@example.com" };
let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>, expo: FakeExpo, web: FakePushService, reports: AlertReport[];
const s = (userId = m.owner.userId, tenantId = env.a, alerts: { publicKey?: string; app?: boolean } = { publicKey: keys.publicKey, app: true }) =>
  createSession({ ...env.deps(), alerts }, { tenantId, actorId: userId });
const push = () => createExpoPush({ fetch: expo.fetch, timeoutMs: 1000 });
const worker = (over: Partial<Parameters<typeof createAlertWorker>[0]> = {}) => createAlertWorker({ service: env.service, db: env.database.db, clock: env.clk.clock,
  send: createPushSender({ keys, fetch: web.fetch, clock: env.clk.clock, timeoutMs: 1000 }), app: push(), timeoutMs: 1000, budgetMs: 10_000,
  report: (e) => { reports.push(e); }, ...over });
const run = () => worker().run();
const ask = async (tenant = env.a) => {
  const id = uid(), at = env.clk.add(1000);
  await env.exec(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
    VALUES ($1,$2,'inbox.reply.send','inbox_reply',$3,'{"destination":"mara.quill@example.com"}','Reply to Mara Quill, 14 Bell Street',$4,$5,$6)`,
  [tenant, id, uid(), uid(), new Date(at), new Date(at + 72 * HOUR)]);
  return id;
};
const on = async (who = s(), token = expo.phone()) => ({ token, id: (await who.addAlertDevice({ token }, uid())).result.id });
const row = async () => (await env.runA("SELECT id,ticket,receipt_due_at FROM alert_devices")).rows as { id: string; ticket: string | null; receipt_due_at: Date | null }[];

beforeAll(async () => { env = await openTwoTenant(START); m = await env.members(); });
afterAll(() => env?.close());
beforeEach(async () => {
  env.clk.now = START; reports = []; expo = createFakeExpo(env.clk.clock); web = createFakePushService(keys.publicKey, env.clk.clock);
  await env.runA("DELETE FROM alert_devices"); await env.runB("DELETE FROM alert_devices"); await env.exec("DELETE FROM approvals");
});

it("registers a phone by its token, once, apart from the browsers and with the token nowhere but its row", async () => {
  const token = expo.phone(), key = uid(), added = await s().addAlertDevice({ token }, key), { id } = added.result;
  expect(await s().addAlertDevice({ token }, key)).toEqual(added);
  await expectErr(s().addAlertDevice({ token: expo.phone() }, key), "IdempotencyConflict");
  const browser = (await s().addAlertDevice(web.phone(), uid())).result.id;
  expect([await s().getAppAlerts(), (await s().getAlerts()).devices.map((d) => d.id)]).toEqual([{ offered: true, devices: [added.result] }, [browser]]);
  const kept = JSON.stringify([added, await env.rows("SELECT * FROM actions WHERE id=$1", [added.actionId]), await env.rows("SELECT * FROM outbox WHERE action_id=$1", [added.actionId])]);
  expect(kept).toContain(id); expect(kept).not.toContain(token.slice(18, -1));
  for (const column of ["endpoint", "ticket", "ticket_at"]) await expect(env.rows(`SELECT ${column} FROM alert_devices`)).rejects.toThrow(/permission denied/);
  expect((await s().removeAlertDevice(id, uid())).result.removed).toBe(true);
});

it("keeps members, companies and the two switches apart", async () => {
  const { token, id } = await on(), b = s(m.ownerB.userId, env.b), inB = (await b.addAlertDevice({ token }, uid())).result.id;
  expect(inB).not.toBe(id);
  for (const denied of [s(m.staff.userId), s(m.ownerB.userId)]) {
    await expectErr(denied.addAlertDevice({ token }, uid()), "TenantDenied"); await expectErr(denied.getAppAlerts(), "TenantDenied");
  }
  expect((await b.removeAlertDevice(id, uid())).result.removed).toBe(false);
  expect((await b.getAppAlerts()).devices.map((d) => d.id)).toEqual([inB]);
  const webOnly = s(undefined, undefined, { publicKey: keys.publicKey }), appOnly = s(undefined, undefined, { app: true });
  await expectErr(webOnly.addAlertDevice({ token }, uid()), "NotFound"); await expectErr(appOnly.addAlertDevice(web.phone(), uid()), "NotFound");
  expect([await webOnly.getAppAlerts(), await appOnly.getAlerts()]).toMatchObject([{ offered: false, devices: [{ id }] }, { publicKey: null, devices: [] }]);
  for (const bad of ["", "ExponentPushToken[]", `x${token}`, `${token}\n`, "ExponentPushToken[a b c d e f g h]", `ExponentPushToken[${"a".repeat(101)}]`, "https://fcm.googleapis.com/x"])
    await expectErr(s().addAlertDevice({ token: bad }, uid()), "ValidationFailed");
  await expectErr(s().addAlertDevice({ token, ...web.phone() }, uid()), "ValidationFailed");
});

it("has no row that is half browser and half app", async () => {
  const { id } = await on(), browser = (await s().addAlertDevice(web.phone(), uid())).result.id, k = ["B".repeat(87), "a".repeat(22)];
  await expect(env.runA("UPDATE alert_devices SET p256dh=$2,auth=$3 WHERE id=$1", [id, ...k])).rejects.toThrow(/alert_devices_keys/);
  await expect(env.runA("UPDATE alert_devices SET auth=NULL WHERE id=$1", [browser])).rejects.toThrow(/alert_devices_keys/);
  await expect(env.runA("UPDATE alert_devices SET ticket='t',ticket_at=now(),receipt_due_at=now() WHERE id=$1", [browser])).rejects.toThrow(/alert_devices_keys/);
  await expect(env.runA("UPDATE alert_devices SET ticket='t' WHERE id=$1", [id])).rejects.toThrow(/alert_devices_receipt/);
});

it("sends a fixed title, the count and the ID, and nothing about the customer", async () => {
  const { token } = await on(), id = await ask();
  expect(await run()).toMatchObject({ tenants: 1, sent: 1, errors: 0 });
  expect(expo.received).toEqual([{ to: token, title: "An approval is waiting for you", data: { count: 1, approvalId: id }, ttl: 86_400, priority: "high", sound: "default", channelId: "approvals" }]);
  env.clk.add(GAP); await ask(); await ask(); await run();
  expect(expo.received[1]).toMatchObject({ title: "2 approvals are waiting for you", data: { count: 2, approvalId: null } });
});

it("leaves the app's phones alone, attempts and all, while the worker cannot send to them", async () => {
  await on(); const browser = web.phone(); await s().addAlertDevice(browser, uid()); await ask();
  const webOnly = () => createAlertWorker({ service: env.service, db: env.database.db, clock: env.clk.clock, timeoutMs: 1000, budgetMs: 10_000,
    send: createPushSender({ keys, fetch: web.fetch, clock: env.clk.clock, timeoutMs: 1000 }) }).run();
  expect(await webOnly()).toMatchObject({ sent: 1 }); env.clk.add(GAP);
  expect([await webOnly(), web.received.length, expo.calls.length]).toEqual([expect.objectContaining({ tenants: 0 }), 1, 0]);
  expect(await run()).toMatchObject({ sent: 1 });
  expect([web.received.length, expo.received.length]).toEqual([1, 1]);
});

it("asks for the receipt after 15 minutes, once, and counts what arrived", async () => {
  await on(); await ask(); await run();
  const { ticket } = (await row())[0]!;
  env.clk.add(GAP); await ask(); await run(); // A second message does not replace the open ticket.
  expect([(await row())[0]!.ticket, expo.asked]).toEqual([ticket, []]);
  env.clk.now = START + 1000 + WAIT;
  expect(await run()).toMatchObject({ delivered: 1, undelivered: 0, errors: 0 });
  expect([expo.asked, await row()]).toEqual([[[ticket]], [expect.objectContaining({ ticket: null, receipt_due_at: null })]]);
  env.clk.add(HOUR);
  expect(await run()).toMatchObject({ delivered: 0, errors: 0 });
  expect([expo.asked.length, reports]).toEqual([1, []]);
});

it("forgets a phone whose receipt says that the app is gone, unless it was turned on again", async () => {
  const phone = await on(); await ask(); await run(); expo.forget(phone.token); env.clk.add(WAIT);
  const back = push(), again = { ...back, receipts: async (ids: readonly string[]) => {
    const got = await back.receipts(ids); await s().addAlertDevice({ token: phone.token }, uid()); return got; } };
  expect(await worker({ app: again }).run()).toMatchObject({ gone: 1 });
  expect(await row()).toMatchObject([{ id: phone.id, ticket: null }]);
  await ask(); await run(); env.clk.add(WAIT);
  expect(await run()).toMatchObject({ gone: 1, delivered: 0 });
  expect(await row()).toEqual([]);
});

it("tells the operator of a message that Apple or Google did not take, without the token", async () => {
  const { token, id } = await on();
  for (const [error, named] of [["InvalidCredentials", "InvalidCredentials"], ["SomethingNew", "other"]] as const) {
    await ask(); await run(); expo.failReceipt(error); env.clk.add(WAIT);
    expect(await run()).toMatchObject({ undelivered: 1, delivered: 0, errors: 0 });
    expect(reports.splice(0)).toEqual([{ tenantId: env.a, deviceId: id, receipt: named }]);
  }
  expect(await row()).toMatchObject([{ id, ticket: null }]); // The phone stays, and nothing is sent again.
  expect(expo.received).toHaveLength(2);
  await ask(); expo.next.push({ error: "MessageRateExceeded" }); await run();
  expect(reports).toEqual([{ tenantId: env.a, deviceId: id, answer: { outcome: "refused", status: 200, error: "MessageRateExceeded" } }]);
  expect(JSON.stringify(reports)).not.toContain(token.slice(18, -1));
});

it("asks again for a receipt that is not there yet, and drops it after a day", async () => {
  expo.loseReceipts(); await on(); await ask(); await run();
  env.clk.add(WAIT); expo.next.push(503);
  expect(await run()).toMatchObject({ errors: 1 });
  expect(await run()).toMatchObject({ errors: 0 }); // Not before another 15 minutes.
  env.clk.add(WAIT); await run();
  expect([expo.asked.length, (await row())[0]!.ticket]).toEqual([1, expect.any(String)]);
  env.clk.add(24 * HOUR); expect(await run()).toMatchObject({ delivered: 0, undelivered: 0, errors: 0 });
  expect(await row()).toMatchObject([{ ticket: null }]);
});

it("drops a ticket after a day also when the push service never answers", async () => {
  await on(); await ask(); await run(); env.clk.add(24 * HOUR); expo.next.push(503);
  expect(await run()).toMatchObject({ errors: 1 });
  expect(await row()).toMatchObject([{ ticket: null }]);
});

it("settles nothing on a registration made while the message was on its way", async () => {
  const phone = await on(), other = await env.addMember(env.a, "owner");
  for (const [who, next] of [[s(), { error: "DeviceNotRegistered" }], [s(other.userId), { error: "DeviceNotRegistered" }], [s(), null]] as const) {
    await ask(); if (next) expo.next.push(next);
    const real = push(), late = { ...real, send: async (...a: Parameters<typeof real.send>) => {
      const answer = await real.send(...a); await who.addAlertDevice({ token: phone.token }, uid()); return answer; } };
    expect(await worker({ app: late }).run()).toMatchObject(next ? { gone: 1 } : { sent: 1 });
    expect(await row()).toMatchObject([{ id: phone.id, ticket: null }]);
    env.clk.add(GAP);
  }
});

it("sends to the app alone when the server has no keys for browsers", async () => {
  await on(); const browser = web.phone(); await s().addAlertDevice(browser, uid()); await ask();
  const appOnly = createAlertWorker({ service: env.service, db: env.database.db, clock: env.clk.clock, app: push(), timeoutMs: 1000, budgetMs: 10_000 });
  expect(await appOnly.run()).toMatchObject({ sent: 1, errors: 0 });
  expect([expo.received.length, web.received.length]).toEqual([1, 0]);
  expect(await run()).toMatchObject({ sent: 1 }); // The browser's turn was not used up.
  expect(web.received).toHaveLength(1);
});

it("asks for receipts also when the sends use up all the time", async () => {
  await on(); await ask(); await run(); env.clk.add(WAIT); await ask();
  // The send lasts until the receipts are asked for. A worker that asks only after its sends waits here in vain, and has no time left.
  const real = push(), slow = { ...real, send: async (...a: Parameters<typeof real.send>) => {
    const answer = await real.send(...a); await vi.waitUntil(() => expo.asked.length > 0, { timeout: 2000, interval: 5 }).catch(() => undefined);
    env.clk.add(20_000); return answer;
  } };
  expect(await worker({ app: slow }).run()).toMatchObject({ sent: 1, delivered: 1 });
});

it("sends to a phone and asks for its receipt in one run, however long each transaction holds the phone", async () => {
  await on(); await ask(); await run(); env.clk.add(WAIT); await ask();
  const { db } = env.database, slow = { ...db, tenant: (async (t, work, o) => db.tenant(t, async (tx) => {
    const done = await work(tx); await new Promise((r) => { setTimeout(r, 100); }); return done;
  }, o)) as typeof db.tenant };
  expect(await worker({ db: slow }).run()).toMatchObject({ sent: 1, delivered: 1, errors: 0 });
});

it("claims nothing when its turn at the database comes too late, and counts the time a message lives from its sending", async () => {
  await on(); await ask();
  const slow = (ms: number) => ({ ...env.database.db, tenant: <T,>(id: string, work: Parameters<typeof env.database.db.tenant<T>>[1]) => env.database.db.tenant<T>(id, (tx) => { env.clk.add(ms); return work(tx); }) });
  expect(await worker({ db: slow(9_500) }).run()).toMatchObject({ tenants: 0, sent: 0, budgetSpent: true });
  expect(await run()).toMatchObject({ sent: 1 });
  env.clk.add(GAP); const id = await ask();
  await env.exec("UPDATE approvals SET expires_at=$2 WHERE id=$1", [id, new Date(env.clk.now + 60_000)]);
  const late = { ...env.database.db, tenant: async <T,>(tid: string, work: Parameters<typeof env.database.db.tenant<T>>[1]) => { const r = await env.database.db.tenant<T>(tid, work); env.clk.add(4_000); return r; } };
  await worker({ db: late }).run();
  expect(expo.received[1]).toMatchObject({ ttl: 56 });
});

it("lets workers at once ask for one receipt between them", async () => {
  await on(); await on(); await ask(); await run(); env.clk.add(WAIT);
  const all = await Promise.all([run(), run(), run()]);
  expect([all.reduce((n, r) => n + r.delivered, 0), all.reduce((n, r) => n + r.errors, 0), expo.asked.flat().length]).toEqual([2, 0, 2]);
});

it("reads Expo's answers for what they are, and calls no other address", async () => {
  const token = expo.phone(), message = { count: 1, approvalId: uid() }, ok = { status: "ok", id: "0191-ab" };
  const answer = async (next: FakeExpo["next"][number]) => { expo.next.push(next); return (await push().send(token, message, 60)).outcome; };
  const outcomes: string[] = [];
  for (const next of [{ body: { data: [ok] } }, { error: "DeviceNotRegistered" }, { error: "MessageTooBig" }, 400, 307, 429, 503, 500, "timeout",
    { body: {} }, { body: [] }, { body: { data: [] } }, { body: { data: [ok, ok] } }, { body: { data: [{ status: "ok" }] } }, { body: { data: [{ status: "ok", id: "a b" }] } },
    { body: { data: "x".repeat(100_000) } }] as const) outcomes.push(await answer(next));
  expect(outcomes).toEqual(["sent", "gone", "refused", "refused", "unknown", "refused", ...Array<string>(10).fill("unknown")]);
  expect(expo.calls.every((c) => c.url === "https://exp.host/--/api/v2/push/send" && c.init.redirect === "manual")).toBe(true);
  expect(expo.calls.some((c) => new Headers(c.init.headers).has("authorization"))).toBe(false);
  expo.calls.length = 0;
  expect(await push().send("https://internal.example.com/x", message, 60)).toEqual({ outcome: "refused", status: null });
  expect(expo.calls).toEqual([]);
  await createExpoPush({ fetch: expo.fetch, timeoutMs: 1000, accessToken: "expo-access" }).send(token, message, 60);
  expect(new Headers(expo.calls[0]!.init.headers).get("authorization")).toBe("Bearer expo-access");
  for (const next of [{ body: { data: [] } }, { body: "x" }, 500, "timeout"] as const) { expo.next.push(next); expect(await push().receipts(["a"])).toBeNull(); }
});
