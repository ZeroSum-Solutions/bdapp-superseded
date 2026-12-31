// Which customer a sentence means (companion.md CP-7). Tenant-scoped reads; the caller checks the permission.
import type { Transaction } from "@zs/db";
import { qAll, qFirst } from "../common.js";
import { usableEmail } from "../delivery/policy.js";

export interface Customer { readonly id: string; readonly name: string; readonly email: string | null; readonly phone: string | null }
/** `full`: the sentence gave the whole display name. */
export interface NamedCustomer extends Customer { readonly full: boolean }
interface Row { id: string; display_name: string | null; normalized_email: string | null; e164_phone: string | null }
const customer = (r: Row): Customer => {
  const email = usableEmail(r.normalized_email);
  return { id: r.id, name: r.display_name ?? email ?? r.e164_phone ?? "Customer", email, phone: r.e164_phone };
};
const COLUMNS = "id, display_name, normalized_email, e164_phone";
/** Both sides alike: NFC, straight quotes, single spaces, lower case, no punctuation at the end. `position` has no wildcards. */
const folded = (value: string) => `lower(rtrim(btrim(regexp_replace(translate(normalize(${value}, NFC), '‘’ʼ', ''''''''), '\\s+', ' ', 'g')), ' .!?,;:…'))`;
const NAME = folded("display_name"), ASKED = folded("$2::text");

export async function customersNamed(tx: Transaction, tenantId: string, name: string, limit: number): Promise<NamedCustomer[]> {
  const rows = await qAll<Row & { whole: boolean }>(tx, `SELECT ${COLUMNS}, ${NAME} = ${ASKED} AS whole FROM crm_contacts
    WHERE tenant_id=$1 AND display_name IS NOT NULL AND ${ASKED} <> ''
      AND position(' ' || ${ASKED} || ' ' IN ' ' || ${NAME} || ' ') > 0
    ORDER BY whole DESC, lower(display_name), id LIMIT $3`, [tenantId, name, limit]);
  return rows.map((r) => ({ ...customer(r), full: r.whole }));
}
/** Whether this customer is one that `name` could have meant. */
export const isNamed = async (tx: Transaction, tenantId: string, contactId: string, name: string): Promise<boolean> =>
  (await qFirst(tx, `SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$3 AND ${ASKED} <> ''
    AND position(' ' || ${ASKED} || ' ' IN ' ' || ${NAME} || ' ') > 0`, [tenantId, name, contactId])) !== undefined;
export const customerById = async (tx: Transaction, tenantId: string, id: string): Promise<Customer | null> => {
  const row = await qFirst<Row>(tx, `SELECT ${COLUMNS} FROM crm_contacts WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  return row ? customer(row) : null;
};
