// data-retention.md over HTTP: owners ask for a deletion and take it back, off by default, never cached.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businessErasureStateSchema, customerErasureStateSchema, erasureOutputSchema } from "@zs/contracts";
import { parseServerEnv } from "../src/config.js";
import { api, BASE_ENV, checkBadEnv, expectErr } from "./api-test-kit.js";
import { appOnDatabase, createApiHarness, signedInMember, type ApiHarness } from "./helpers.js";

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness({ erasures: true }); });
afterAll(async () => { await h?.close(); });
const contact = async (who: ReturnType<typeof api>) =>
  ((await who.post("/v1/crm/contacts", { displayName: "Linnea", email: `linnea-${randomUUID().slice(0, 8)}@haldenrowe.example` })).body as
    { result: { contact: { id: string } } }).result.contact.id;

describe("/v1/contacts/:id/erasure and /v1/erasures", () => {
  it("plans and cancels the deletion of one customer, and keeps staff and tenants apart", async () => {
    const [a, b] = [api(h.app, h.a.token), api(h.app, h.b.token)], id = await contact(a), path = `/v1/contacts/${id}/erasure`;
    const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "staff")).token);
    const outsider = api(h.app, (await signedInMember(h.database, h.fixture, h.a.tenantId, "owner", { membership: false })).token);
    for (const who of [staff, outsider]) expectErr(await who.post(path), 403, "Forbidden");
    for (const res of [await b.post(path), await b.get(path), await a.post(`/v1/contacts/${randomUUID()}/erasure`)]) expectErr(res, 404, "NotFound");
    expectErr(await a.post(path, undefined, { key: null }), 400, "ValidationFailed");
    expectErr(await a.post("/v1/contacts/nope/erasure"), 400, "ValidationFailed");
    expect((await h.app.request(path)).status).toBe(401);

    const key = randomUUID(), asked = await a.post(path, undefined, { key }), { result } = erasureOutputSchema.parse(asked.body);
    expect([asked.status, asked.headers.get("cache-control"), result.changed, result.request.status]).toEqual([201, "no-store", true, "waiting"]);
    expect(Date.parse(result.request.dueAt) - Date.parse(result.request.requestedAt)).toBe(24 * 3_600_000);
    expect((await a.post(path, undefined, { key })).body).toEqual(asked.body);
    for (const who of [a, staff]) {
      const res = await who.get(path);
      expect([customerErasureStateSchema.parse(res.body).request, res.headers.get("cache-control")]).toEqual([result.request, "no-store"]);
    }
    const cancel = `/v1/erasures/${result.request.id}/cancel`;
    expectErr(await staff.post(cancel), 403, "Forbidden"); expectErr(await b.post(cancel), 404, "NotFound");
    const back = await a.post(cancel);
    expect([back.status, erasureOutputSchema.parse(back.body).result.request.status]).toEqual([200, "cancelled"]);
    expectErr(await a.post(cancel), 409, "Conflict", { reason: "erasure_closed" });
  });

  it("asks for the business's name and says what to close first", async () => {
    const b = api(h.app, h.b.token), path = "/v1/erasures/business";
    const staff = api(h.app, (await signedInMember(h.database, h.fixture, h.b.tenantId, "staff")).token);
    expectErr(await staff.post(path, { businessName: "Tenant B" }), 403, "Forbidden");
    expectErr(await b.post(path, {}), 400, "ValidationFailed");
    expectErr(await b.post(path, { businessName: "Tenant A" }), 409, "Conflict", { reason: "name_mismatch" });
    await h.database.pool.query("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,created_at,updated_at) VALUES ($1,'studio','month','active',now(),now())",
      [h.b.tenantId]);
    expectErr(await b.post(path, { businessName: "Tenant B" }), 409, "Conflict", { reason: "close_first", closeFirst: ["plan"] });
    expect(businessErasureStateSchema.parse((await b.get(path)).body)).toEqual({ request: null, closeFirst: ["plan"], stopped: null });
    await h.database.pool.query("UPDATE tenant_plans SET cancel_at_period_end=true WHERE tenant_id=$1", [h.b.tenantId]);
    const asked = await b.post(path, { businessName: "tenant b" }), { request } = erasureOutputSchema.parse(asked.body).result;
    expect([asked.status, request.scope, request.contactId]).toEqual([201, "business", null]);
    expect(businessErasureStateSchema.parse((await staff.get(path)).body)).toEqual({ request, closeFirst: null, stopped: null });
    expect(businessErasureStateSchema.parse((await api(h.app, h.a.token).get(path)).body)).toEqual({ request: null, closeFirst: [], stopped: null });
  });
});

it("is a 404 until ERASURES=on (DR-20)", async () => {
  const off = api(appOnDatabase(h.database.db), h.a.token), id = await contact(off);
  for (const res of [await off.get(`/v1/contacts/${id}/erasure`), await off.post(`/v1/contacts/${id}/erasure`), await off.get("/v1/erasures/business"),
    await off.post("/v1/erasures/business", { businessName: "Tenant A" }), await off.post(`/v1/erasures/${randomUUID()}/cancel`)]) expectErr(res, 404, "NotFound");
  expect([undefined, "off", "on"].map((v) => parseServerEnv({ ...BASE_ENV, ...(v ? { ERASURES: v } : {}) }).erasures)).toEqual([false, false, true]);
  checkBadEnv(parseServerEnv, BASE_ENV, [[{ ERASURES: "yes" }, "ERASURES"]]);
});
