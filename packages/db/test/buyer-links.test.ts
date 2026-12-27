// Storage rules of an owner's buyer link (docs/requirements/connections.md C-44). Synthetic data.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, insertConnSql, seedContact, seedMember, useTwoTenantDb, type DbRole } from "./helpers.js";

const NOW = "2026-12-27T12:00:00.000Z", LATER = "2027-12-27T12:00:00.000Z";
const t = useTwoTenantDb();
const owner = randomUUID(), ownerB = randomUUID(), connection = randomUUID(), connectionB = randomUUID();
let contactB: string;
const END = "UPDATE buyer_links SET buyer_id=NULL, buyer_name=NULL, contact_email=NULL, ended_at=$3, ended_by=$4, end_reason='unlinked' WHERE tenant_id=$1 AND id=$2";
const contact = (tid = t.a.id) => seedContact(t.s, tid, "Rosa", `${randomUUID()}@example.com`, NOW);
const link = async (r: DbRole, o: { contactId?: string; id?: string; tenantId?: string; connectionId?: string; buyer?: string | null; expires?: string } = {}) => {
  const id = o.id ?? randomUUID(), tid = o.tenantId ?? t.a.id;
  await r.exec("INSERT INTO buyer_links (tenant_id,id,contact_id,connection_id,buyer_id,buyer_name,contact_email,linked_by,linked_at,expires_at)"
    + " VALUES ($1,$2,$3,$4,$5,'Corner Shop','rosa@example.com',$6,$7,$8)",
  [tid, id, o.contactId ?? await contact(tid), o.connectionId ?? connection, o.buyer === undefined ? "r_77" : o.buyer, owner, NOW, o.expires ?? LATER]);
  return id;
};
beforeAll(async () => {
  await seedMember(t.s, t.a.id, owner, "owner", NOW); await seedMember(t.s, t.b.id, ownerB, "owner", NOW);
  for (const [tid, id] of [[t.a.id, connection], [t.b.id, connectionB]] as const)
    await t.s.exec(insertConnSql(true), [tid, id, "composio", "shopify", `ca_${id}`, "1", "fixture.myshopify.com", "active", tid === t.a.id ? owner : ownerB, NOW]);
  contactB = await contact(t.b.id);
});

describe("buyer_links (C-44)", () => {
  it("holds one link per contact until it ends, and another after it", async () => {
    const contactId = await contact(), first = await link(t.a, { contactId });
    await expectCode(link(t.a, { contactId }), "23505", "buyer_links_one_per_contact");
    await t.a.exec(END, [t.a.id, first, NOW, owner]);
    await link(t.a, { contactId });
    expect(await t.a.count("SELECT 1 FROM buyer_links WHERE contact_id=$1", [contactId])).toBe(2);
  });

  it("ends once, for every role, and then names no retailer or address", async () => {
    for (const r of [t.a, t.s]) {
      const id = await link(t.a), end = (sql: string, extra: unknown[] = [NOW, owner]) => r.exec(sql, [t.a.id, id, ...extra]);
      // An end that keeps any of the three is refused, and so is a link that lost one without ending.
      for (const col of ["buyer_id", "buyer_name", "contact_email"])
        await expectCode(end(END.replace(`${col}=NULL, `, "")), "23514", "buyer_links_blank", col);
      await expectCode(end("UPDATE buyer_links SET buyer_id='r_78' WHERE tenant_id=$1 AND id=$2", []), "23514", "buyer_links_guard");
      await end(END);
      await expectCode(end(END), "23514", "buyer_links_guard");
      await expectCode(end("UPDATE buyer_links SET buyer_id='r_77', buyer_name='x', contact_email='rosa@example.com', ended_at=NULL, ended_by=NULL, end_reason=NULL WHERE tenant_id=$1 AND id=$2", []),
        "23514", "buyer_links_guard");
    }
  });

  it("refuses a link without a retailer, and one that ends before it starts", async () => {
    await expectCode(link(t.a, { buyer: null }), "23514", "buyer_links_blank");
    await expectCode(link(t.a, { buyer: "r_77 or 1" }), "23514", "buyer_links_buyer_id");
    await expectCode(link(t.a, { expires: NOW }), "23514", "buyer_links_term");
  });

  it("keeps each tenant to its own, under the runtime role", async () => {
    const id = await link(t.a);
    expect(await t.b.count("SELECT 1 FROM buyer_links")).toBe(0);
    expect(await t.b.count(END, [t.a.id, id, NOW, owner])).toBe(0);
    await expectCode(link(t.b), "42501");
    // Neither a contact nor a connection of another tenant can be linked, even by its own row.
    await expectCode(link(t.a, { contactId: contactB }), "23503");
    await expectCode(link(t.a, { connectionId: connectionB }), "23503");
    await denySql(t.a, "42501", [
      ["DELETE FROM buyer_links WHERE tenant_id=$1", [t.a.id]],
      ["UPDATE buyer_links SET expires_at=expires_at WHERE tenant_id=$1", [t.a.id]],
      ["UPDATE buyer_links SET contact_id=contact_id WHERE tenant_id=$1", [t.a.id]],
    ]);
    await expectCode(t.s.exec("DELETE FROM buyer_links WHERE tenant_id=$1", [t.a.id]), "42501");
  });

  it("stays on the reply that was drafted through it", async () => {
    const contactId = await contact(), linkId = await link(t.a, { contactId }), id = randomUUID();
    const reply = (replyId: string, l: string) => t.a.exec("INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,drafted_by,created_at,buyer_link_id)"
      + " VALUES ($1,$2,$3,'Your order','Text',$4,$5,$6)", [t.a.id, replyId, contactId, owner, NOW, l]);
    await reply(id, linkId);
    await expectCode(reply(randomUUID(), randomUUID()), "23503", "inbox_replies_buyer_link");
    await expectCode(t.a.exec("UPDATE inbox_replies SET buyer_link_id=NULL WHERE tenant_id=$1 AND id=$2", [t.a.id, id]), "42501");
    await expectCode(t.s.exec("UPDATE inbox_replies SET buyer_link_id=NULL WHERE tenant_id=$1 AND id=$2", [t.a.id, id]), "23514", "inbox_replies_guard");
  });
});
