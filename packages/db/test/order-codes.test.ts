// Storage rules of a one-time order code (docs/requirements/connections.md C-46). Synthetic data.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, seedContact, seedMember, useTwoTenantDb } from "./helpers.js";

const NOW = "2026-12-27T12:00:00.000Z", LATER = "2026-12-28T12:00:00.000Z";
const t = useTwoTenantDb(), owner = randomUUID();
let contactA: string, contactB: string;
const INSERT = "INSERT INTO order_codes (tenant_id,id,contact_id,order_number,reply_email,created_by,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)";
const make = async (o: { tenantId?: string; contactId?: string; number?: string; email?: string; expires?: string } = {}, r = t.a) => {
  const id = randomUUID();
  await r.exec(INSERT, [o.tenantId ?? t.a.id, id, o.contactId ?? contactA, o.number ?? "1042", o.email ?? "rosa@example.com", owner, NOW, o.expires ?? LATER]);
  return id;
};
beforeAll(async () => {
  await seedMember(t.s, t.a.id, owner, "owner", NOW);
  contactA = await seedContact(t.s, t.a.id, "Rosa", "rosa@example.com", NOW);
  contactB = await seedContact(t.s, t.b.id, "Rosa", "rosa@example.com", NOW);
});

describe("order_codes (C-46)", () => {
  it("keeps each tenant to its own, under the runtime role", async () => {
    const id = await make();
    expect(await t.a.count("SELECT id FROM order_codes WHERE id=$1", [id])).toBe(1);
    expect(await t.b.count("SELECT id FROM order_codes")).toBe(0);
    expect(await t.b.count("UPDATE order_codes SET used_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING id", [t.a.id, id, NOW])).toBe(0);
    await expectCode(make({}, t.b), "42501");
    // Another tenant's customer cannot be named, even by its own row.
    await expectCode(make({ contactId: contactB }), "23503");
  });

  it("hides the number of checks from the API's role, which cannot reset it, move a code or keep it alive", async () => {
    const id = await make();
    await denySql(t.a, "42501", [
      ["SELECT attempts FROM order_codes WHERE tenant_id=$1", [t.a.id]],
      ["UPDATE order_codes SET attempts=0 WHERE tenant_id=$1", [t.a.id]],
      ["UPDATE order_codes SET expires_at=now() WHERE tenant_id=$1", [t.a.id]],
      ["UPDATE order_codes SET reply_email='x@example.com' WHERE tenant_id=$1", [t.a.id]],
      ["DELETE FROM order_codes WHERE tenant_id=$1", [t.a.id]],
    ]);
    // The worker counts and cleans up, and does nothing else.
    await t.s.exec("UPDATE order_codes SET attempts=10 WHERE tenant_id=$1 AND id=$2", [t.a.id, id]);
    await expectCode(t.s.exec("UPDATE order_codes SET attempts=11 WHERE tenant_id=$1 AND id=$2", [t.a.id, id]), "23514", "order_codes_attempts");
    await expectCode(t.s.exec("UPDATE order_codes SET used_at=NULL WHERE tenant_id=$1 AND id=$2", [t.a.id, id]), "42501");
    await t.s.exec("DELETE FROM order_codes WHERE tenant_id=$1 AND id=$2", [t.a.id, id]);
  });

  it("refuses an empty number or address, and a code that ends before it starts", async () => {
    await expectCode(make({ number: "" }), "23514", "order_codes_order_number");
    await expectCode(make({ email: "" }), "23514", "order_codes_reply_email");
    await expectCode(make({ expires: NOW }), "23514", "order_codes_term");
  });
});
