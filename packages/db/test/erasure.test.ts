// data-retention.md DR-2, DR-3, DR-5: a receipt never changes, and who may change a deletion request.
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { denySql, expectCode, seedContact, useTwoTenantDb, type Runner } from "./helpers.js";

const t = useTwoTenantDb();
const AT = "2026-12-24T09:00:00.000Z", DUE = "2026-12-25T09:00:00.000Z", WEEK = "2026-12-31T09:00:00.000Z", SOON = "2026-12-25T08:59:59.999Z";
const RESULT = { outcome: "queued", status: "draft", notice: "queued", customerNotice: "queued", changed: true, applied: true,
  id: randomUUID(), approvalId: randomUUID(), contact: { id: randomUUID(), name: "Mira" }, body: "Hi Mira" };
let tid: string, contact: string;
const writers = (): [string, Runner][] => [["service", t.s.run], ["owner of the table", (w) => t.admin(w)]];
beforeAll(async () => { tid = t.a.id; contact = await seedContact(t.s, tid); });

const action = async () => {
  const id = randomUUID();
  await t.s.exec("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,approval_reference,idempotency_key,result,created_at)"
    + " VALUES ($1,$2,$3,'test.order',$4,$5,$6,$7,$8,$9)", [tid, id, randomUUID(), JSON.stringify({ tenantId: tid, type: "contact", id: contact }),
    JSON.stringify({ note: "Hi Mira" }), JSON.stringify({ tenantId: tid, id: randomUUID() }), id, JSON.stringify(RESULT), AT]);
  return id;
};

it("refuses every change of a receipt to every role, and lets the service role empty the working copy (DR-2, DR-3)", async () => {
  const id = await action(), other = randomUUID();
  const row = () => t.s.one("SELECT * FROM actions WHERE tenant_id=$1 AND id=$2", [tid, id]);
  const before = await row();
  const columns: [string, unknown][] = [["tenant_id", t.b.id], ["id", other], ["actor_id", other], ["action_type", "other"],
    ["target", "{}"], ["approval_reference", null], ["created_at", DUE]];
  const words = Object.keys(RESULT).filter((k) => !["contact", "body"].includes(k))
    .flatMap((k) => [{ ...RESULT, [k]: "sent" }, Object.fromEntries(Object.entries(RESULT).filter(([n]) => n !== k))]);
  for (const [who, run] of writers()) {
    const set = (sql: string, ...p: unknown[]) => run((tx) => tx.query(`UPDATE actions SET ${sql} WHERE tenant_id=$1 AND id=$2`, [tid, id, ...p]));
    // The service role has no right to touch these columns at all; the table's owner meets the guard.
    for (const [column, value] of columns) await expectCode(set(`${column}=$3`, value), "42501", undefined, `${who} ${column}`);
    for (const result of [...words, { ...RESULT, contact: { id: other } }, {}, null, "text"])
      await expectCode(set("result=$3", JSON.stringify(result)), "42501", "actions_receipt_guard", `${who} ${JSON.stringify(result)}`);
    await expectCode(run((tx) => tx.query("DELETE FROM actions WHERE tenant_id=$1 AND id=$2", [tid, id])), "42501", undefined, who);
    await expectCode(run((tx) => tx.query("TRUNCATE actions CASCADE")), "42501", undefined, who);
  }
  expect(await row()).toEqual(before);
  const gone = { ...RESULT, contact: { id: RESULT.contact.id, name: "[erased]" }, body: "[erased]" };
  const empty = "UPDATE actions SET payload='{}', result=$3, idempotency_key=$4, text_erased_at=$5 WHERE tenant_id=$1 AND id=$2";
  await t.s.exec(empty, [tid, id, JSON.stringify(gone), `redacted:${id}`, AT]);
  expect(await row()).toEqual({ ...before, payload: {}, result: gone, idempotency_key: `redacted:${id}`, text_erased_at: new Date(AT) });
  for (const at of [null, DUE]) await expectCode(t.s.exec(empty, [tid, id, JSON.stringify(gone), id, at]), "42501", "actions_receipt_guard");
  await denySql(t.a, "42501", ["update actions set text_erased_at=now()", "delete from actions"]);
});

const COLS = "tenant_id,id,scope,contact_id,requested_by,requested_at,due_at";
const values = (over: Record<string, unknown> = {}) => Object.values(
  { tenant: tid, id: randomUUID(), scope: "customer", contact, by: randomUUID(), at: AT, due: DUE, ...over });
const INSERT = `INSERT INTO erasure_requests (${COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7)`;

it("keeps one open request per customer and one per business, and refuses a shapeless one (DR-5, DR-13)", async () => {
  const first = randomUUID();
  await t.a.exec(INSERT, values({ id: first }));
  await expectCode(t.a.exec(INSERT, values()), "23505", "erasure_requests_open_customer");
  await t.a.exec(INSERT, values({ scope: "business", contact: null, due: WEEK }));
  await expectCode(t.a.exec(INSERT, values({ scope: "business", contact: null, due: WEEK })), "23505", "erasure_requests_open_business");
  const second = await seedContact(t.s, tid);
  for (const [over, name] of [[{ contact: null }, "contact"], [{ scope: "business", contact: second }, "contact"], [{ scope: "x", contact: second }, null],
    [{ contact: second, due: SOON }, "due"], [{ scope: "business", contact: null, due: DUE }, "due"]] as const)
    await expectCode(t.a.exec(INSERT, values(over)), "23514", name === null ? undefined : `erasure_requests_${name}`);
  // Another tenant's customer cannot be named, and another tenant's requests are neither seen nor changed.
  await expectCode(t.b.exec(INSERT, values({ tenant: t.b.id })), "23503");
  await expectCode(t.b.exec(INSERT, values({ contact: second })), "42501");
  expect(await t.b.rows("SELECT id FROM erasure_requests")).toEqual([]);
  expect((await t.b.exec("UPDATE erasure_requests SET status='cancelled', cancelled_by=$1, cancelled_at=now()", [randomUUID()])).rowCount).toBe(0);
  await t.a.exec("UPDATE erasure_requests SET status='cancelled', cancelled_by=$3, cancelled_at=$4 WHERE tenant_id=$1 AND id=$2",
    [tid, first, randomUUID(), AT]);
  await t.a.exec(INSERT, values());
});

it("lets the API's login only take a waiting request back, and keeps a closed one as it is (DR-5)", async () => {
  const add = async () => { const id = randomUUID(); await t.a.exec(INSERT, values({ id, contact: await seedContact(t.s, tid) })); return id; };
  const id = await add(), W = " WHERE tenant_id=$1 AND id=$2", cancel = `UPDATE erasure_requests SET status='cancelled', cancelled_by=$2, cancelled_at=now()${W}`;
  await expectCode(t.a.exec(`INSERT INTO erasure_requests (${COLS},status) VALUES ($1,$2,$3,$4,$5,$6,$7,'erasing')`, values()), "42501");
  for (const sql of ["due_at=now()", "contact_id=NULL", "requested_by=id", "finished_at=now()"])
    await expectCode(t.a.exec(`UPDATE erasure_requests SET ${sql}${W}`, [tid, id]), "42501", undefined, sql);
  for (const st of ["erasing", "stopped", "waiting"])
    await expectCode(t.a.exec(`UPDATE erasure_requests SET status='${st}'${W}`, [tid, id]), "42501", "erasure_requests_guard", st);
  await expectCode(t.a.exec(`DELETE FROM erasure_requests${W}`, [tid, id]), "42501");
  await expectCode(t.s.exec(`UPDATE erasure_requests SET status='finished', finished_at=now()${W}`, [tid, id]), "23514", "erasure_requests_guard");
  await t.s.exec(`UPDATE erasure_requests SET status='erasing'${W}`, [tid, id]);
  await expectCode(t.a.exec(cancel, [tid, id]), "23514", "erasure_requests_guard");
  // DR-11, DR-19: one pass is not enough, the second waits 15 minutes, and the addresses are there between the two and at no other time.
  const set = (sql: string, ...p: unknown[]) => t.s.exec(`UPDATE erasure_requests SET ${sql}${W}`, [tid, id, ...p]), LATER = "2026-12-24T09:15:00.000Z";
  const refused = (name: string, sql: string, ...p: unknown[]) => expectCode(set(sql, ...p), "23514", `erasure_requests_${name}`, sql);
  await refused("both_passes", "status='finished', finished_at=now()");
  await refused("addresses", "addresses='{}'"); await refused("addresses", "first_pass_at=$3", AT);
  await set("first_pass_at=$3, addresses='{}', counts='{}'", AT);
  await refused("addresses", "last_pass_at=$3", LATER);
  await refused("last_pass", "last_pass_at=$3, addresses=NULL", "2026-12-24T09:14:59.999Z");
  for (const column of ["addresses", "first_pass_at", "attempts", "*"]) await expectCode(t.a.exec(`SELECT ${column} FROM erasure_requests`), "42501", undefined, column);
  await expectCode(t.a.exec(`UPDATE erasure_requests SET counts='{}'${W}`, [tid, id]), "42501");
  await set("last_pass_at=$3, addresses=NULL", LATER);
  expect(await t.a.rows("SELECT status, counts FROM erasure_requests WHERE id=$1", [id])).toEqual([{ status: "erasing", counts: {} }]);
  await set("status='finished', finished_at=now()");
  const taken = await add();
  await t.a.exec(cancel, [tid, taken]);
  for (const closed of [id, taken]) {
    await expectCode(t.s.exec(`UPDATE erasure_requests SET status='erasing', finished_at=NULL${W}`, [tid, closed]), "23514", "erasure_requests_guard");
    await expectCode(t.a.exec(cancel, [tid, closed]), "23514", "erasure_requests_guard");
    await expectCode(t.admin((tx) => tx.query(`UPDATE erasure_requests SET due_at=now()${W}`, [tid, closed])), "23514", "erasure_requests_guard");
  }
});

it("keeps a deleted customer as it is, and lets only the service role delete one (DR-8)", async () => {
  const [gone, here] = [await seedContact(t.s, tid), await seedContact(t.s, tid)];
  await t.s.exec("UPDATE crm_contacts SET display_name='Deleted customer', erased_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, gone, AT]);
  for (const set of ["display_name='Mira'", "erased_at=NULL", "updated_at=now()"])
    for (const [who, run] of writers())
      await expectCode(run((tx) => tx.query(`UPDATE crm_contacts SET ${set} WHERE tenant_id=$1 AND id=$2`, [tid, gone])), "23514", "crm_contacts_erased_guard", `${who} ${set}`);
  await expectCode(t.a.exec("UPDATE crm_contacts SET display_name='Mira' WHERE tenant_id=$1 AND id=$2", [tid, gone]), "23514", "crm_contacts_erased_guard");
  await expectCode(t.a.exec("UPDATE crm_contacts SET erased_at=now() WHERE tenant_id=$1 AND id=$2", [tid, here]), "42501");
  await expectCode(t.a.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,created_at,updated_at,erased_at) VALUES ($1,$2,'Mira',now(),now(),now())",
    [tid, randomUUID()]), "42501", "crm_contacts_erased_guard");
  expect((await t.b.exec("UPDATE crm_contacts SET display_name='Mira' WHERE id=$1", [here])).rowCount).toBe(0);
});
