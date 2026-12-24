// data-retention.md DR-3: what is left of a working copy. Keeps what is known to be harmless; every other string goes.
import type { JsonValue } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll } from "../common.js";

export const ERASED = "[erased]", DELETED_CUSTOMER = "Deleted customer";
/** An address made by a deletion (DR-8). No message can go to it, and it says nothing about whose it was. */
export const isErasedAddress = (address: string) => address.endsWith("@erased.invalid");
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const INSTANT = /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d))?$/;
/** Keys that only ever hold a word from a fixed list. A key whose words somebody types (`source`, `reason`, `note`) is not here. */
const WORD_KEYS: ReadonlySet<string> = new Set([
  "status", "channel", "actionType", "type", "kind", "currency", "outcome", "notice", "customerNotice", "purpose", "role", "match",
]);
const WORD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/, NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Keys, numbers, booleans, nesting, UUIDs, instants and fixed words stay. A key that is no plain field name can be text too, so it goes.
 * Below `payload` is what somebody proposed, in any shape they liked: a birthday, a number, a name under `role`. Only UUIDs
 * and booleans stay there.
 */
export function blankText(value: unknown, key: string | null = null, proposed = key === "payload"): JsonValue {
  if (typeof value === "string")
    return UUID.test(value) || (!proposed && (INSTANT.test(value) || (key !== null && WORD_KEYS.has(key) && WORD.test(value)))) ? value : ERASED;
  if (Array.isArray(value)) return value.map((v) => blankText(v, key, proposed));
  if (typeof value !== "object" || value === null) return proposed && typeof value === "number" ? ERASED : (value ?? null) as JsonValue;
  return Object.fromEntries(Object.entries(value).map(([k, v], i) =>
    [NAME.test(k) || UUID.test(k) ? k : `${ERASED}${i}`, blankText(v, k, proposed || k === "payload")]));
}

/**
 * For rows whose text no role may update (DR-4): each goes and comes back changed, in one statement, so rows that point at it never
 * miss it. The join makes the delete run first. Answers with the rows as they were.
 */
export async function rewriteRows<T extends { readonly id: string }>(
  tx: Transaction, table: "approvals" | "inbox_replies", where: string, params: readonly unknown[], change: (row: T) => object,
): Promise<T[]> {
  const rows = (await qAll<{ row: T }>(tx,
    `SELECT to_jsonb(x) AS row FROM ${table} x WHERE x.tenant_id=$1 AND ${where} ORDER BY x.id FOR UPDATE`, [...params])).map((r) => r.row);
  if (rows.length > 0) await tx.query(`WITH gone AS (DELETE FROM ${table} WHERE tenant_id=$1 AND id=ANY($2::uuid[]) RETURNING id)
    INSERT INTO ${table} SELECT n.* FROM jsonb_populate_recordset(NULL::${table}, $3::jsonb) n JOIN gone ON gone.id=n.id`,
  [params[0], rows.map((r) => r.id), JSON.stringify(rows.map((r) => ({ ...r, ...change(r) })))]);
  return rows;
}
