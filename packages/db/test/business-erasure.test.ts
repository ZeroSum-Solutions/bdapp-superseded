// data-retention.md DR-15, DR-16: the function that empties a business, and that nothing else can delete what it can.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, useTwoTenantDb } from "./helpers.js";
import { catalogTenantTables, seedTenantTables } from "./tenant-tables.js";

const t = useTwoTenantDb(), AT = "2026-12-24T09:00:00.000Z", LIMIT = 1_000;
/** DR-16: what stays, whole or without its text. */
const STAYS = ["actions", "crm_contacts", "erasure_requests", "message_deliveries", "outbox", "plan_checkouts", "plan_invoices", "plan_subscriptions", "tenant_plans", "tenants",
  "voice_calls", "voice_textback_consents", "voice_textback_disclosures", "wallet_billing_events", "wallet_ledger", "wallet_reservations", "wallet_topups", "wallets"];
let tables: string[], request: string;
const rowsOf = async (tenant: string) => Object.fromEntries(await Promise.all(tables.map(async (name) =>
  [name, (await t.admin((tx) => tx.query(`SELECT row_to_json(x)::text AS r FROM public.${name} x WHERE tenant_id=$1 ORDER BY 1`, [tenant]))).rows.map((r) => (r as { r: string }).r)] as const)));
const erase = (tenant = t.a.id, limit = LIMIT) => t.s.one<{ c: Record<string, number> }>("SELECT erase_business_rows($1,$2,$3) AS c", [tenant, AT, limit]).then((r) => r.c);
const begin = () => t.s.exec("UPDATE erasure_requests SET status='erasing', trace='{}' WHERE tenant_id=$1 AND id=$2", [t.a.id, request]);

beforeAll(async () => {
  const catalog = await t.s.run(catalogTenantTables); tables = catalog.map((c) => c.name);
  for (const who of [t.a, t.b]) for (const row of await t.s.run((tx) => seedTenantTables(tx, who.id, catalog))) await who.exec(row.sql, row.params);
  request = (await t.s.one<{ id: string }>("SELECT id FROM erasure_requests WHERE tenant_id=$1", [t.a.id])).id;
}, 60_000);

describe("deleting a business", () => {
  it("is refused while none is running, to the service role and the API's login, and in a history to every role (DR-15)", async () => {
    const by = async (...functions: string[]) => (await t.admin((tx) => tx.query<{ name: string }>(`SELECT DISTINCT c.relname AS name FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid
      JOIN pg_proc p ON p.oid=g.tgfoid WHERE p.proname=ANY($1) ORDER BY 1`, [functions]))).rows.map((r) => r.name);
    const history = await by("booking_page_disclosures_append_only", "site_history_append_only", "voice_textback_append_only"), guarded = [...await by("business_erasure_only"), ...history];
    expect([guarded.length, history.length]).toEqual([45, 6]);
    const all = async (note: string) => {
      const gone = (name: string) => (tx: Parameters<Parameters<typeof t.s.run>[0]>[0]) => tx.query(`DELETE FROM ${name} WHERE tenant_id=$1`, [note === "neighbour" ? t.b.id : t.a.id]);
      for (const name of guarded) await expectCode(t.s.run(gone(name)), "42501", undefined, `${note} service ${name}`);
      for (const name of history) await expectCode(t.admin(gone(name)), "42501", undefined, `${note} owner ${name}`);
    };
    await all("waiting");
    await expectCode(erase(), "42501", "erase_business_rows");
    await begin();
    await all("neighbour");
    await expectCode(erase(t.b.id), "42501", "erase_business_rows");
    // Not even then does a receipt, a proof of consent or a row of the wallet go.
    for (const name of ["actions", "voice_textback_consents", "wallet_ledger", "tenant_plans", "erasure_requests"]) await denySql(t.s, "42501", [`DELETE FROM ${name}`]);
    await denySql(t.a, "42501", ["SELECT erase_business_rows(tenant_id, now(), 1) FROM tenants", "SELECT business_erasure_running(tenant_id) FROM tenants",
      ...guarded.map((name) => `DELETE FROM ${name}`)]);
  }, 60_000);

  it("leaves the rows of DR-16 without text, and the neighbour as it was", async () => {
    const before = await rowsOf(t.b.id), action = randomUUID(), result = { outcome: "queued", changed: true, id: action, contact: { id: action, name: "Mira" }, body: "Hi Mira" };
    const [contact, delivery, reservation] = [randomUUID(), randomUUID(), randomUUID()];
    await t.s.exec("UPDATE tenants SET name='Halden Mira', provisioning_owner_email='mira@example.test' WHERE tenant_id=$1", [t.a.id]);
    for (const [id, approval] of [[action, JSON.stringify({ tenantId: t.a.id, id: action })], [randomUUID(), null]] as const)
      await t.s.exec("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,approval_reference,idempotency_key,result,created_at) VALUES ($1,$2,$2,'test.order',$3,$4,$5,$6,$7,$8)",
        [t.a.id, id, JSON.stringify({ type: "contact", id: contact }), JSON.stringify({ note: "Mira" }), approval, `for mira ${id}`, JSON.stringify(approval ? result : ["Mira"]), AT]);
    await t.s.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) VALUES ($1,$2,'Mira','mira@example.test','+15550101234',$3,$3)", [t.a.id, contact, AT]);
    await t.s.exec("INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) VALUES ($1,$2,$2,'message.send_requested','{\"body\":\"Hi Mira\"}',$3)", [t.a.id, action, AT]);
    await t.s.exec("INSERT INTO message_deliveries (tenant_id,id,outbox_id,message_id,channel,purpose,contact_id,action_id,subject,body,next_attempt_at,idempotency_key,recipient_address,request,created_at,updated_at)"
      + " VALUES ($1,$2,$3,$2,'email','transactional',$4,$3,'Hi Mira','Hi Mira',$5,'k-1','mira@example.test','{\"text\":\"Hi Mira\"}',$5,$5)", [t.a.id, delivery, action, contact, AT]);
    await t.s.exec("INSERT INTO wallet_reservations (tenant_id,id,delivery_id,amount,status,created_at,job_kind,job_id) VALUES ($1,$2,$3,5,'held',$4,'message_delivery',$3)", [t.a.id, reservation, delivery, AT]);
    // More than one step of what stays, and nothing to go by but the mark that is missing.
    const more = Array.from({ length: 8 }, () => randomUUID());
    for (const id of more) {
      await t.s.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at) VALUES ($1,$2,'Mira',$3,$4,$4)", [t.a.id, id, `mira-${id}@example.test`, AT]);
      await t.s.exec("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at) VALUES ($1,$2,$2,'test.order','{}','{}',$4,'{\"name\":\"Mira\"}',$3)", [t.a.id, id, AT, `redacted:${id}`]);
      await t.s.exec("INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) VALUES ($1,$2,$2,'message.send_requested','{\"body\":\"Hi Mira\"}',$3)", [t.a.id, id, AT]);
      await t.s.exec("INSERT INTO message_deliveries (tenant_id,id,outbox_id,message_id,channel,purpose,contact_id,action_id,body,next_attempt_at,idempotency_key,created_at,updated_at)"
        + " VALUES ($1,$2,$2,$2,'email','transactional',$2,$2,'Hi Mira',$3,$4,$3,$3)", [t.a.id, id, AT, `k-${id}`]);
      await t.s.exec("INSERT INTO wallet_reservations (tenant_id,id,delivery_id,amount,status,created_at,job_kind,job_id) VALUES ($1,$2,$2,5,'held',$3,'message_delivery',$2)", [t.a.id, id, AT]);
    }
    // The first step, however small, takes every way in, and stops the webhooks before the marks of what they had are gone.
    let last = await erase(t.a.id, 1), steps = 1;
    for (const name of ["connections", "automation_tokens", "tenant_members", "site_hosts"]) expect(await t.s.rows(`SELECT 1 FROM ${name} WHERE tenant_id=$1`, [t.a.id]), name).toEqual([]);
    expect(await t.s.rows("SELECT enabled FROM webhook_endpoints WHERE tenant_id=$1", [t.a.id])).toEqual([{ enabled: false }]);
    // The small steps of a big business end where one big step does, and none of them is a big one.
    for (last = await erase(t.a.id, 3); Object.keys(last).length; last = await erase(t.a.id, 3)) {
      steps += 1; // At most 3 rows deleted and 3 emptied.
      for (const name of ["actions", "outbox", "message_deliveries", "crm_contacts"]) expect(last[name] ?? 0, name).toBeLessThanOrEqual(6);
    }
    expect(steps).toBeGreaterThan(20);
    const left = await rowsOf(t.a.id);
    expect(Object.keys(left).filter((name) => left[name]!.length).sort()).toEqual(STAYS);
    expect(JSON.stringify(left)).not.toMatch(/mira/i);
    const one = (sql: string, id: string) => t.s.one(sql, [t.a.id, id]);
    expect(await one("SELECT payload, result, idempotency_key, text_erased_at, approval_reference FROM actions WHERE tenant_id=$1 AND id=$2", action)).toEqual({ payload: {}, idempotency_key: `redacted:${action}`,
      result: { outcome: "queued", changed: true, id: action, contact: { id: action } }, text_erased_at: new Date(AT), approval_reference: { tenantId: t.a.id, id: action } });
    expect(await one("SELECT status, subject, body, recipient_address, request FROM message_deliveries WHERE tenant_id=$1 AND id=$2", delivery))
      .toEqual({ status: "pending", subject: null, body: "[erased]", recipient_address: null, request: {} });
    expect(await one("SELECT display_name, normalized_email, e164_phone, erased_at FROM crm_contacts WHERE tenant_id=$1 AND id=$2", contact))
      .toEqual({ display_name: "Deleted customer", normalized_email: `${contact}@erased.invalid`, e164_phone: null, erased_at: new Date(AT) });
    expect(await t.s.rows("SELECT name, provisioning_owner_email FROM tenants WHERE tenant_id=$1", [t.a.id])).toEqual([{ name: "Deleted business", provisioning_owner_email: null }]);
    expect(await rowsOf(t.b.id)).toEqual(before);
  }, 60_000);

  it("deletes children before their parents, in every table but the ones that stay", async () => {
    const source = (await t.s.one<{ s: string }>("SELECT pg_get_functiondef('erase_business_rows(uuid,timestamptz,integer)'::regprocedure) AS s")).s;
    const order = [...source.slice(source.indexOf("FOREACH"), source.indexOf("LOOP")).matchAll(/'([a-z_+]+)'/g)].map((m) => m[1]!), at = (name: string) => order.findIndex((o) => o.split("+").includes(name));
    const parents = await t.admin((tx) => tx.query<{ child: string; parent: string; rule: string }>(`SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent, confdeltype::text AS rule
      FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace AND conrelid<>confrelid`));
    const cascades = new Set(parents.rows.filter((k) => k.rule === "c" && at(k.child) < 0).map((k) => k.child));
    expect([...cascades].sort()).toEqual(["alert_devices", "approval_alerts", "home_briefings"]);
    expect(tables.filter((name) => at(name) < 0 && !cascades.has(name))).toEqual(STAYS.filter((name) => at(name) < 0));
    expect(parents.rows.filter((k) => at(k.child) > at(k.parent) && at(k.parent) >= 0).map((k) => `${k.child} after ${k.parent}`)).toEqual([]);
  });
});
