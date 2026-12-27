// Storage rules of the oauth connection tier (docs/requirements/connections.md C-35, C-38). Synthetic data.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { denySql, expectCode, insertConnSql, seedMember, useTwoTenantDb, type DbRole } from "./helpers.js";

const NOW = "2026-12-27T12:00:00.000Z", SEALED = "s".repeat(64);
const t = useTwoTenantDb();
const mA = randomUUID(), mA2 = randomUUID(), mB = randomUUID();
beforeAll(async () => {
  await seedMember(t.s, t.a.id, mA, "owner", NOW); await seedMember(t.s, t.a.id, mA2, "owner", NOW);
  await seedMember(t.s, t.b.id, mB, "owner", NOW);
});

const attempt = async (tenantId: string, member: string, o: { status?: string; toolkit?: string; refresh?: string | null } = {}) => {
  const connectionId = randomUUID(), refresh = o.refresh === undefined ? SEALED : o.refresh;
  await t.s.exec("INSERT INTO connection_oauth_attempts (tenant_id,id,connection_id,toolkit,created_by,browser_hash,state_hash,status,"
    + "verifier_sealed,verifier_key_id,access_sealed,access_key_id,access_expires_at,refresh_sealed,refresh_key_id,external_account_id,"
    + "account_domain,account_label,expires_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'k1',$9,'k1',$10,$11,$12,"
    + "'77','hatchery.etsy.com','Hatchery',$10,$10,$10)",
  [tenantId, randomUUID(), connectionId, o.toolkit ?? "etsy", member, "a".repeat(43), "b".repeat(43), o.status ?? "verified", SEALED, NOW,
    refresh, refresh === null ? null : "k1"]);
  return connectionId;
};
const confirm = (r: DbRole, tenantId: string, id: string, member: string, o: { toolkit?: string; account?: string; domain?: string } = {}) =>
  r.exec(insertConnSql(false), [tenantId, id, "oauth", o.toolkit ?? "etsy", o.account ?? "77", o.domain ?? "hatchery.etsy.com", "active", member, NOW]);
const off = (id: string) => t.s.exec("UPDATE connections SET status='disconnected', account_label=NULL WHERE id=$1", [id]);

describe("oauth connections (C-35, C-38)", () => {
  it("moves the sealed tokens on confirm and blanks the attempt", async () => {
    const id = await attempt(t.a.id, mA);
    await confirm(t.a, t.a.id, id, mA);
    expect(await t.s.rows("SELECT access_sealed, refresh_sealed, generation::int AS generation FROM connection_credentials WHERE connection_id=$1", [id]))
      .toEqual([{ access_sealed: SEALED, refresh_sealed: SEALED, generation: 1 }]);
    expect(await t.s.rows("SELECT status, verifier_sealed, access_sealed, refresh_sealed FROM connection_oauth_attempts WHERE connection_id=$1", [id]))
      .toEqual([{ status: "confirmed", verifier_sealed: null, access_sealed: null, refresh_sealed: null }]);
    // A second insert of the same connection finds no verified attempt and never makes a second credential.
    await off(id);
    await expect(confirm(t.a, t.a.id, id, mA)).rejects.toThrow();
  });

  it("keeps a token with no refresh token", async () => {
    const id = await attempt(t.a.id, mA, { toolkit: "faire", refresh: null });
    await confirm(t.a, t.a.id, id, mA, { toolkit: "faire" });
    expect(await t.s.rows("SELECT refresh_sealed, refresh_key_id FROM connection_credentials WHERE connection_id=$1", [id]))
      .toEqual([{ refresh_sealed: null, refresh_key_id: null }]);
    await off(id);
  });

  it("refuses a connection whose attempt is missing, unfinished or different", async () => {
    const constraint = "connections_verified_attempt";
    await expectCode(confirm(t.a, t.a.id, randomUUID(), mA), "23514", constraint);
    await expectCode(confirm(t.a, t.a.id, await attempt(t.a.id, mA, { status: "started" }), mA), "23514", constraint);
    const id = await attempt(t.a.id, mA);
    await expectCode(confirm(t.a, t.a.id, id, mA2), "23514", constraint);
    await expectCode(confirm(t.a, t.a.id, id, mA, { toolkit: "faire" }), "23514", constraint);
    await expectCode(confirm(t.a, t.a.id, id, mA, { account: "78" }), "23514", constraint);
    await expectCode(confirm(t.a, t.a.id, id, mA, { domain: "other.etsy.com" }), "23514", constraint);
    // The other tenant can use neither its own row nor this one's.
    await expectCode(confirm(t.b, t.b.id, id, mB), "23514", constraint);
    await expectCode(confirm(t.b, t.a.id, id, mA), "42501");
    expect(await t.s.count("SELECT 1 FROM connection_credentials WHERE connection_id=$1", [id])).toBe(0);
  });

  it("hides both tables from the runtime role and still refuses a native row", async () => {
    await denySql(t.a, "42501", ["SELECT * FROM connection_oauth_attempts", "DELETE FROM connection_oauth_attempts",
      "SELECT * FROM connection_credentials", "UPDATE connection_credentials SET generation=2", "DELETE FROM connection_credentials",
      [insertConnSql(false), [t.a.id, randomUUID(), "native", "shopify", "1", "s.myshopify.com", "active", mA, NOW]]]);
  });

  it("keeps no secret in a finished attempt and no key ID without its text", async () => {
    const id = await attempt(t.a.id, mA);
    await expectCode(t.s.exec("UPDATE connection_oauth_attempts SET status='cancelled' WHERE connection_id=$1", [id]), "23514", "connection_oauth_attempts_blank");
    await expectCode(t.s.exec("UPDATE connection_oauth_attempts SET refresh_sealed=NULL WHERE connection_id=$1", [id]), "23514", "connection_oauth_attempts_key_ids");
  });
});
