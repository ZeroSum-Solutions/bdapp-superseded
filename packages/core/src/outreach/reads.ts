// OS-22: tenant-scoped outreach reads (never returns tokens, cursors or leases).
import {
  OUTREACH_PROSPECT_STATUSES, OUTREACH_RESULTS_HORIZON_DAYS, OUTREACH_RESULTS_MAX, type ListOutreachProspectsQuery, type OutreachCampaignDetail,
  type OutreachCampaignRecord, type OutreachMailboxRecord, type OutreachProspectPage, type OutreachResults,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { decodeCursor, encodeCursor } from "../reads/cursor.js";
import {
  CAMPAIGN_COLUMNS, campaignMailboxIds, campaignRecord, loadCampaign, loadCampaignSteps,
  MAILBOX_COLUMNS, PROSPECT_COLUMNS, prospectRecord, q1, qRows,
  type CampaignRow, type MailboxRow, type ProspectRow,
} from "./records.js";
import { localMoment } from "./schedule.js";

export const [COUNTED_SEND_STATUSES, PROSPECT_FILTER_STATUSES] = [
  Object.freeze(["sending", "sent", "uncertain", "lost"] as const), OUTREACH_PROSPECT_STATUSES,
] as const;
export const tenantToday = async (tx: Transaction, tenantId: string, now: Date): Promise<string> =>
  localMoment((await q1<{ time_zone: string | null }>(tx, "SELECT time_zone FROM business_profiles WHERE tenant_id=$1",
    [tenantId]))?.time_zone ?? "UTC", now.getTime()).date;
async function sendsToday(tx: Transaction, tid: string, today: string, mbIds: readonly string[]) {
  const counts = new Map<string, number>(mbIds.map((id) => [id, 0]));
  if (mbIds.length === 0) return counts;
  for (const r of await qRows<{ mailbox_id: string; n: number }>(tx,
    `SELECT mailbox_id, count(*)::int AS n FROM outreach_sends WHERE tenant_id=$1 AND mailbox_id = ANY($2::uuid[])
       AND local_send_date=$3::date AND status = ANY($4::text[]) GROUP BY mailbox_id`,
    [tid, mbIds, today, COUNTED_SEND_STATUSES])) counts.set(r.mailbox_id, r.n);
  return counts;
}
export async function listOutreachCampaigns(tx: Transaction, tid: string): Promise<OutreachCampaignRecord[]> {
  const rows = await qRows<CampaignRow>(tx,
    `SELECT ${CAMPAIGN_COLUMNS} FROM outreach_campaigns WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT 200`, [tid]);
  const links = new Map<string, string[]>();
  if (rows.length > 0) for (const l of await qRows<{ campaign_id: string; mailbox_id: string }>(tx,
    `SELECT campaign_id, mailbox_id FROM outreach_campaign_mailboxes WHERE tenant_id=$1 AND campaign_id = ANY($2::uuid[])
      ORDER BY mailbox_id`, [tid, rows.map((r) => r.id)]))
    links.set(l.campaign_id, [...(links.get(l.campaign_id) ?? []), l.mailbox_id]);
  return rows.map((r) => campaignRecord(r, links.get(r.id) ?? []));
}
export async function getOutreachCampaign(
  tx: Transaction, tid: string, id: string, now: Date,
): Promise<OutreachCampaignDetail | null> {
  const row = await loadCampaign(tx, tid, id);
  if (!row) return null;
  const [mailboxIds, steps] = [await campaignMailboxIds(tx, tid, id), await loadCampaignSteps(tx, tid, id)];
  const countRows = await qRows<{ status: string; n: number }>(tx,
    "SELECT status, count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 GROUP BY status", [tid, id]);
  const perMb = await sendsToday(tx, tid, await tenantToday(tx, tid, now), mailboxIds);
  return {
    campaign: campaignRecord(row, mailboxIds),
    steps: steps.map((s) => ({ stepNumber: s.step_number, delayBusinessDays: s.delay_business_days, subject: s.subject, body: s.body })),
    prospectCounts: Object.fromEntries(countRows.map((c) => [c.status, c.n])),
    sendsToday: mailboxIds.map((mailboxId) => ({ mailboxId, count: perMb.get(mailboxId) ?? 0 })),
  };
}
export async function listOutreachProspects(
  tx: Transaction, tid: string, cid: string, query: ListOutreachProspectsQuery,
): Promise<OutreachProspectPage | null> {
  if (!(await q1(tx, "SELECT 1 FROM outreach_campaigns WHERE tenant_id=$1 AND id=$2", [tid, cid]))) return null;
  const cursor = decodeCursor("outreach.prospects", { cursor: query.cursor, offset: 0 });
  const rows = await qRows<ProspectRow>(tx,
    `SELECT ${PROSPECT_COLUMNS} FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 AND ($3::text IS NULL OR status=$3)
       ${cursor ? "AND (email > $5::text OR (email = $5::text AND id > $6::uuid))" : ""} ORDER BY email, id LIMIT $4`,
    [tid, cid, query.status ?? null, query.limit + 1, ...(cursor ?? [])]);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map(prospectRecord), limit: query.limit, offset: 0, nextOffset: null,
    nextCursor: rows.length > query.limit && last ? encodeCursor("outreach.prospects", [last.email, last.id]) : null };
}
export async function listOutreachMailboxes(tx: Transaction, tid: string, now: Date): Promise<OutreachMailboxRecord[]> {
  const rows = await qRows<MailboxRow>(tx, `SELECT ${MAILBOX_COLUMNS} FROM outreach_mailboxes WHERE tenant_id=$1 ORDER BY email`, [tid]);
  const counts = await sendsToday(tx, tid, await tenantToday(tx, tid, now), rows.map((r) => r.id));
  return rows.map((r) => ({ id: r.id, email: r.email, displayName: r.display_name, status: r.status,
    pausedUntil: r.paused_until?.toISOString() ?? null, dailyLimit: r.daily_limit, sendsToday: counts.get(r.id) ?? 0 }));
}

interface ResultRow {
  id: string; name: string; status: OutreachCampaignRecord["status"]; first_sent_at: Date | null;
  prospects: number; contacted: number; matured: number; matured_replies: number; bounced: number; unsubscribed: number; deals: number;
}
/**
 * OS-26: totals per campaign, with no name or address. A reply counts only for a person whose first email is at least the
 * horizon old, and only when it came inside the horizon, so a young campaign is never compared with an old one.
 */
export async function outreachResults(tx: Transaction, tid: string, now: Date): Promise<OutreachResults> {
  const rows = await qRows<ResultRow>(tx,
    `WITH picked AS (
       SELECT id, name, status, created_at FROM outreach_campaigns WHERE tenant_id=$1 ORDER BY created_at DESC, id LIMIT $4),
     people AS (
       SELECT p.campaign_id, p.id, p.email, p.status, s.attempt_started_at AS first_at
         FROM outreach_prospects p JOIN picked c ON c.id=p.campaign_id
         LEFT JOIN outreach_sends s ON s.tenant_id=p.tenant_id AND s.prospect_id=p.id AND s.step_number=1 AND s.status='sent'
        WHERE p.tenant_id=$1 AND p.status <> 'excluded'),
     facts AS (
       SELECT e.campaign_id, e.status, e.first_at, e.first_at <= $2::timestamptz - make_interval(days => $3) AS matured,
         EXISTS (SELECT 1 FROM outreach_inbound_events i WHERE i.tenant_id=$1 AND i.prospect_id=e.id AND i.kind='reply'
           AND i.received_at >= e.first_at AND i.received_at <= e.first_at + make_interval(days => $3)) AS replied,
         e.status='bounced' OR EXISTS (SELECT 1 FROM outreach_inbound_events i
           WHERE i.tenant_id=$1 AND i.prospect_id=e.id AND i.kind='bounce') AS bounced,
         CASE WHEN u.source LIKE 'outreach:%' THEN EXISTS (SELECT 1 FROM outreach_sends s
             WHERE s.tenant_id=$1 AND s.prospect_id=e.id AND 'outreach:' || s.id::text = u.source)
           ELSE u.address IS NOT NULL OR e.status='unsubscribed' END AS left_us,
         EXISTS (SELECT 1 FROM crm_contacts k JOIN crm_deals d ON d.tenant_id=k.tenant_id AND d.contact_id=k.id
           WHERE k.tenant_id=$1 AND k.normalized_email=e.email AND d.created_at >= e.first_at) AS dealt
         FROM people e LEFT JOIN suppressions u ON u.tenant_id=$1 AND u.channel='email' AND u.address=e.email
           AND u.reason IN ('unsubscribe', 'marketing_unsubscribe') AND u.created_at >= e.first_at)
     SELECT c.id, c.name, c.status, min(f.first_at) AS first_sent_at,
       count(f.campaign_id)::int AS prospects, count(f.first_at)::int AS contacted,
       (count(*) FILTER (WHERE f.matured))::int AS matured,
       (count(*) FILTER (WHERE f.matured AND f.replied))::int AS matured_replies,
       (count(*) FILTER (WHERE f.first_at IS NOT NULL AND f.bounced))::int AS bounced,
       (count(*) FILTER (WHERE f.first_at IS NOT NULL AND f.left_us))::int AS unsubscribed,
       (count(*) FILTER (WHERE f.dealt))::int AS deals
       FROM picked c LEFT JOIN facts f ON f.campaign_id=c.id
      GROUP BY c.id, c.name, c.status, c.created_at ORDER BY c.created_at DESC, c.id`,
    [tid, now, OUTREACH_RESULTS_HORIZON_DAYS, OUTREACH_RESULTS_MAX]);
  return { asOf: now.toISOString(), horizonDays: OUTREACH_RESULTS_HORIZON_DAYS, items: rows.map((r) => ({
    campaignId: r.id, name: r.name, status: r.status, firstSentAt: r.first_sent_at?.toISOString() ?? null,
    prospects: r.prospects, contacted: r.contacted, matured: r.matured, maturedReplies: r.matured_replies,
    bounced: r.bounced, unsubscribed: r.unsubscribed, deals: r.deals })) };
}
