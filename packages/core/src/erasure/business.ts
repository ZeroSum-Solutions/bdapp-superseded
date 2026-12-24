// data-retention.md DR-14 to DR-16: deletes a whole business. Each step is a transaction of its own and can be repeated, so a crash or the end
// of a run loses nothing. The rows go by the database function `erase_business_rows`, which works only while this deletion runs.
import type { SiteObjectLister, SiteObjectStore } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll, qFirst, qHit } from "../common.js";
import type { DetachedHost } from "../sites/hosts.js";
import { forEachLimited, STORE_CONCURRENCY } from "../sites/limit.js";
import { retractHostPointer } from "../sites/sync.js";
import { releaseReservation } from "../wallet/index.js";
import type { ErasureCounts } from "./customer.js";
import { closeFirst } from "./requests.js";

/** What the rows said and the last steps need: who may have signed in here, and the public host names (DR-15). */
export interface BusinessTrace { readonly users: readonly string[]; readonly hosts: readonly DetachedHost[] }
/** The sign-in service. `tenantOf` is the business that a user's token names, or null for a user who is gone. */
export interface AuthUsers { tenantOf(userId: string): Promise<string | null>; remove(userId: string): Promise<void> }
export interface BusinessPorts { readonly files: SiteObjectStore & SiteObjectLister; readonly users: AuthUsers }
/** Rows of each kind in one transaction. */
export const ROWS_PER_STEP = 2_000;

/**
 * DR-14 again, now that it is due. Whatever is still open stops the deletion before anything is gone. Somebody who left the team earlier has
 * no row, only receipts of what they did. An actor who is no user, such as an agent, is found nowhere by the last step.
 */
export async function beginBusiness(tx: Transaction, t: string): Promise<{ readonly stop: readonly string[] } | { readonly trace: BusinessTrace }> {
  const stop = await closeFirst(tx, t);
  if (stop.length > 0) return { stop };
  const users = await qAll<{ user_id: string }>(tx, `SELECT user_id FROM tenant_members WHERE tenant_id=$1 AND user_id IS NOT NULL
    UNION SELECT actor_id FROM actions WHERE tenant_id=$1 ORDER BY 1`, [t]);
  const hosts = await qAll<{ host: string; assignment: string }>(tx, "SELECT host, assignment FROM site_hosts WHERE tenant_id=$1 ORDER BY host", [t]);
  return { trace: { users: users.map((u) => u.user_id), hosts: hosts.map((h) => ({ host: h.host, assignment: Number(h.assignment) })) } };
}

/** The public site goes offline: each host name says that it is retired, which a late publish cannot take back. */
export async function retireHosts(store: SiteObjectStore, hosts: readonly DetachedHost[]) {
  await forEachLimited(hosts, STORE_CONCURRENCY, async (host) => { if (!(await retractHostPointer(store, host))) throw new Error("A host name is busy"); });
}

/** One step through the tables. An empty answer says that nothing is left to delete or to empty. */
export async function eraseRows(tx: Transaction, t: string, now: Date): Promise<ErasureCounts> {
  const { counts } = (await qFirst<{ counts: ErasureCounts }>(tx, "SELECT erase_business_rows($1,$2,$3) AS counts", [t, now, ROWS_PER_STEP]))!;
  // The work that this money was held for is gone. The hold of a message ends with the message (delivery.md).
  for (const { id } of await qAll<{ id: string }>(tx, "SELECT id FROM wallet_reservations WHERE tenant_id=$1 AND status='held' AND job_kind<>'message_delivery' ORDER BY id", [t]))
    await releaseReservation(tx, { tenantId: t, reservationId: id, now });
  return counts;
}

/** The next objects under the tenant's own prefix (sites.ts `siteObjectKeys`, media.ts, document-intake). Zero when there are none. */
export async function eraseFiles(files: BusinessPorts["files"], t: string): Promise<number> {
  const prefix = `t/${t}/`, keys = await files.list(prefix);
  if (keys.some((key) => !key.startsWith(prefix))) throw new Error("The store listed another prefix");
  await forEachLimited(keys, STORE_CONCURRENCY, (key) => files.delete(key));
  return keys.length;
}

/** Only a user whose token still names this business, and who is in no other one. Found by ID, never by email. */
export async function eraseUsers(service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>, users: AuthUsers, t: string, ids: readonly string[]): Promise<number> {
  let gone = 0;
  for (const id of ids) {
    if (await service((tx) => qHit(tx, "SELECT 1 FROM tenant_members WHERE user_id=$1 LIMIT 1", [id])) || await users.tenantOf(id) !== t) continue;
    await users.remove(id); gone += 1;
  }
  return gone;
}
