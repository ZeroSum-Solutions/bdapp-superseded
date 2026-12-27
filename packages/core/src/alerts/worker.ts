// Sends one alert per waiting approval and phone (approvals.md A-19), and asks Expo what became of those to the owner app (A-21).
import { ROLE_PERMISSIONS, roleCan, type AlertMessage, type MemberRole } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { qAll, safeReport } from "../common.js";
import type { AppPush, AppPushAnswer, Receipt } from "./expo-push.js";
import type { PushAnswer, PushSender } from "./web-push.js";

export const ALERT_GAP_MS = 5 * 60_000, ALERT_ATTEMPTS = 3, RECEIPT_WAIT_MS = 15 * 60_000;
const DAY_SECONDS = 86_400, TENANTS_PER_RUN = 100, RECEIPTS_PER_CALL = 100;
const APPROVERS = (Object.keys(ROLE_PERMISSIONS) as MemberRole[]).filter((role) => roleCan(role, "approve"));

type Kind = "web" | "app";
/** $1 now, $2 the roles that approve, $3 the kinds that this worker can send to. */
const READY = `m.tenant_id=d.tenant_id AND m.id=d.member_id AND m.role::text=ANY($2) AND d.kind=ANY($3) AND (d.last_message_at IS NULL OR d.last_message_at<=$1::timestamptz-interval '${ALERT_GAP_MS} milliseconds')`;
const WAITING = `a.tenant_id=d.tenant_id AND a.status='pending' AND a.expires_at>$1 AND a.requested_at>=d.enabled_at AND a.requested_by<>m.user_id
  AND NOT EXISTS (SELECT 1 FROM approval_alerts x WHERE x.tenant_id=a.tenant_id AND x.approval_id=a.id AND x.device_id=d.id
    AND (x.state<>'refused' OR x.attempts>=${ALERT_ATTEMPTS}))`;

/** Service role: the tenants with something to send, the longest waiting first. */
export const dueAlertTenants = async (tx: Transaction, now: Date, kinds: readonly Kind[]): Promise<string[]> => (await qAll<{ tenant_id: string }>(tx,
  `SELECT d.tenant_id FROM alert_devices d JOIN tenant_members m ON ${READY}
    WHERE EXISTS (SELECT 1 FROM approvals a WHERE ${WAITING})
    GROUP BY d.tenant_id ORDER BY min(coalesce(d.last_message_at,d.enabled_at)),d.tenant_id LIMIT ${TENANTS_PER_RUN}`, [now, APPROVERS, kinds])).map((r) => r.tenant_id);

interface Device { readonly id: string; readonly endpoint: string; readonly kind: Kind; readonly p256dh: string | null; readonly auth: string | null }
interface Claim { readonly approval_id: string; readonly device_id: string; readonly expires_at: Date }
/**
 * Committed before any call. The device lock and its `last_message_at` keep two workers apart. The approval's lock reads it as it
 * is now, and leaves one that is being decided to a later run.
 */
async function claim(tx: Transaction, tId: string, now: Date, kinds: readonly Kind[]) {
  const devices = await qAll<Device>(tx, `SELECT d.id,d.endpoint,d.kind,d.p256dh,d.auth FROM alert_devices d JOIN tenant_members m ON ${READY}
    WHERE d.tenant_id=$4 ORDER BY d.id FOR UPDATE OF d SKIP LOCKED`, [now, APPROVERS, kinds, tId]);
  if (devices.length === 0) return [];
  const claims = await qAll<Claim>(tx, `WITH c AS (INSERT INTO approval_alerts AS x (tenant_id,approval_id,device_id,claimed_at)
      SELECT d.tenant_id,a.id,d.id,$1 FROM alert_devices d JOIN tenant_members m ON ${READY} JOIN approvals a ON ${WAITING}
       WHERE d.tenant_id=$4 AND d.id=ANY($5) FOR SHARE OF a SKIP LOCKED
      ON CONFLICT (tenant_id,approval_id,device_id) DO UPDATE SET state='sending',attempts=x.attempts+1,claimed_at=EXCLUDED.claimed_at
        WHERE x.state='refused' AND x.attempts<${ALERT_ATTEMPTS} RETURNING approval_id,device_id)
    SELECT c.approval_id,c.device_id,a.expires_at FROM c JOIN approvals a ON a.tenant_id=$4 AND a.id=c.approval_id`,
  [now, APPROVERS, kinds, tId, devices.map((d) => d.id)]);
  await tx.query("UPDATE alert_devices SET last_message_at=$2 WHERE tenant_id=$1 AND id=ANY($3)", [tId, now, [...new Set(claims.map((c) => c.device_id))]]);
  return devices.flatMap((device) => {
    const own = claims.filter((c) => c.device_id === device.id);
    return own.length === 0 ? [] : [{ device, approvals: own.map((c) => c.approval_id), expiresAt: Math.max(...own.map((c) => c.expires_at.getTime())) }];
  });
}
type Message = Awaited<ReturnType<typeof claim>>[number];
async function settle(tx: Transaction, tId: string, claimedAt: Date, done: readonly (Message & { answer: AppPushAnswer })[]) {
  for (const { device, approvals, answer } of done) {
    // Only the registration that was claimed: one made meanwhile has no `last_message_at`, or a later one.
    if (answer.outcome === "gone") await tx.query("DELETE FROM alert_devices WHERE tenant_id=$1 AND id=$2 AND last_message_at=$3", [tId, device.id, claimedAt]);
    else if (answer.outcome !== "unknown") await tx.query(`UPDATE approval_alerts SET state=$4
      WHERE tenant_id=$1 AND device_id=$2 AND approval_id=ANY($3) AND state='sending'`, [tId, device.id, approvals, answer.outcome]);
    // One open ticket per phone: a second message inside the wait does not push the first one's receipt away.
    if (answer.ticket !== undefined) await tx.query(`UPDATE alert_devices SET ticket=$4,ticket_at=$3,receipt_due_at=$5
      WHERE tenant_id=$1 AND id=$2 AND last_message_at=$3 AND ticket IS NULL`, [tId, device.id, claimedAt, answer.ticket, new Date(claimedAt.getTime() + RECEIPT_WAIT_MS)]);
  }
}

/** Service role: the tenants with a receipt to ask for. */
const dueReceiptTenants = async (tx: Transaction, now: Date): Promise<string[]> => (await qAll<{ tenant_id: string }>(tx,
  `SELECT tenant_id FROM alert_devices WHERE receipt_due_at<=$1 GROUP BY tenant_id ORDER BY min(receipt_due_at),tenant_id LIMIT ${TENANTS_PER_RUN}`, [now])).map((r) => r.tenant_id);
interface Ticket { readonly id: string; readonly ticket: string; readonly ticket_at: Date }
/** Committed before the call, so two workers never ask for the same receipt, and one that never comes is asked for again later. */
const claimReceipts = (tx: Transaction, tId: string, now: Date) => qAll<Ticket>(tx, `UPDATE alert_devices SET receipt_due_at=$3
  WHERE tenant_id=$1 AND id IN (SELECT id FROM alert_devices WHERE tenant_id=$1 AND receipt_due_at<=$2 ORDER BY receipt_due_at LIMIT ${RECEIPTS_PER_CALL} FOR UPDATE SKIP LOCKED)
  RETURNING id,ticket,ticket_at`, [tId, now, new Date(now.getTime() + RECEIPT_WAIT_MS)]);
/** `ticket` in every statement: a phone that was turned on again meanwhile has none. */
async function settleReceipts(tx: Transaction, tId: string, now: Date, tickets: readonly Ticket[], receipts: ReadonlyMap<string, Receipt> | null) {
  for (const { id, ticket, ticket_at } of tickets) {
    const receipt = receipts?.get(ticket);
    if (receipt === "DeviceNotRegistered") await tx.query("DELETE FROM alert_devices WHERE tenant_id=$1 AND id=$2 AND ticket=$3", [tId, id, ticket]);
    else if (receipt !== undefined || now.getTime() - ticket_at.getTime() >= DAY_SECONDS * 1000)
      await tx.query("UPDATE alert_devices SET ticket=NULL,ticket_at=NULL,receipt_due_at=NULL WHERE tenant_id=$1 AND id=$2 AND ticket=$3", [tId, id, ticket]);
  }
}

export interface AlertRunSummary {
  readonly tenants: number; readonly sent: number; readonly gone: number; readonly refused: number; readonly unknown: number;
  /** From Expo's receipts: Apple or Google took the message, or did not. */
  readonly delivered: number; readonly undelivered: number; readonly errors: number; readonly budgetSpent: boolean;
}
/** IDs, outcomes and the push service's status only: never an address or a key. */
export type AlertReport = { readonly tenantId: string } & ({ readonly deviceId: string; readonly answer: PushAnswer } | { readonly deviceId: string; readonly receipt: Receipt } | { readonly error: unknown });
export function createAlertWorker(cfg: {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>; readonly db: ScopedDatabase; readonly clock: { now(): Date };
  /** Browsers. Absent, as `app`: that kind gets nothing, and uses up no attempt. */ readonly send?: PushSender; readonly app?: AppPush; readonly timeoutMs: number; readonly budgetMs: number; readonly report?: (event: AlertReport) => void;
}) {
  const nowMs = () => cfg.clock.now().getTime(), kinds: readonly Kind[] = [...(cfg.send ? ["web" as const] : []), ...(cfg.app ? ["app" as const] : [])];
  const sendTo = (d: Device, text: AlertMessage, ttl: number): Promise<AppPushAnswer> => d.kind === "app" ? cfg.app!.send(d.endpoint, text, ttl)
    : cfg.send!({ endpoint: d.endpoint, keys: { p256dh: d.p256dh!, auth: d.auth! } }, JSON.stringify(text), ttl);
  return {
    async run(): Promise<AlertRunSummary> {
      const started = nowMs(), count = { tenants: 0, sent: 0, gone: 0, refused: 0, unknown: 0, delivered: 0, undelivered: 0, errors: 0 };
      const spent = () => nowMs() - started + cfg.timeoutMs > cfg.budgetMs;
      /** This run's transactions one at a time: a claim skips a phone that is locked, and must not find it locked by the run's own other half. */
      let last: Promise<unknown> = Promise.resolve();
      const inTenant = <T>(tenantId: string, work: (tx: Transaction) => Promise<T>): Promise<T> => {
        const next = last.then(() => cfg.db.tenant(tenantId, work));
        last = next.catch(() => undefined);
        return next;
      };
      /** A claim may have waited for its turn, so the time left and the clock are read when it runs. `null`: no time is left. */
      const inTime = <T>(work: (tx: Transaction, now: Date) => Promise<T>) => async (tx: Transaction) => {
        if (spent()) return null;
        const now = cfg.clock.now();
        return { now, got: await work(tx, now) };
      };
      /** One company after another. False: the time ran out, and a later run does the rest. */
      const each = async (tenants: readonly string[], work: (tenantId: string) => Promise<void | false>): Promise<boolean> => {
        for (const tenantId of tenants) {
          // A claim is spent when it commits, so none is made without the time to send it.
          if (spent()) return false;
          try { if (await work(tenantId) === false) return false; } catch (error) { count.errors += 1; safeReport(cfg.report, { tenantId, error }); }
        }
        return true;
      };
      const sends = async () => each(await cfg.service((tx) => dueAlertTenants(tx, new Date(started), kinds)), async (tenantId) => {
        count.tenants += 1;
        const claimed = await inTenant(tenantId, inTime((tx, now) => claim(tx, tenantId, now, kinds)));
        if (claimed === null) { count.tenants -= 1; return false; }
        const { now, got: messages } = claimed, sentAt = nowMs();
        const done = await Promise.all(messages.map(async (m) => {
          const deviceId = m.device.id, ttl = Math.ceil((m.expiresAt - sentAt) / 1000);
          const text: AlertMessage = { count: m.approvals.length, approvalId: m.approvals.length === 1 ? m.approvals[0]! : null };
          const answer = await sendTo(m.device, text, Math.max(0, Math.min(ttl, DAY_SECONDS)));
          count[answer.outcome] += 1;
          if (answer.outcome === "refused" || answer.outcome === "unknown") safeReport(cfg.report, { tenantId, deviceId, answer });
          return { ...m, answer };
        }));
        await inTenant(tenantId, (tx) => settle(tx, tenantId, now, done));
      });
      const ask = async (app: AppPush) => each(await cfg.service((tx) => dueReceiptTenants(tx, new Date(started))), async (tenantId) => {
        const claimed = await inTenant(tenantId, inTime((tx, now) => claimReceipts(tx, tenantId, now)));
        if (claimed === null) return false;
        const { now, got: tickets } = claimed;
        if (tickets.length === 0) return; // Another worker has them.
        const receipts = await app.receipts(tickets.map((t) => t.ticket));
        await inTenant(tenantId, (tx) => settleReceipts(tx, tenantId, now, tickets, receipts)); // Without an answer it still drops the ones a day old.
        if (receipts === null) throw new Error("The push service gave no receipts");
        for (const { id: deviceId, ticket } of tickets) {
          const receipt = receipts.get(ticket);
          if (receipt === undefined) continue;
          count[receipt === "ok" ? "delivered" : receipt === "DeviceNotRegistered" ? "gone" : "undelivered"] += 1;
          if (receipt !== "ok" && receipt !== "DeviceNotRegistered") safeReport(cfg.report, { tenantId, deviceId, receipt });
        }
      });
      // The calls side by side, so that neither uses up the other's time. Both end before the caller closes the pools.
      const all = await Promise.allSettled([sends(), cfg.app ? ask(cfg.app) : true]);
      const failed = all.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      return { ...count, budgetSpent: all.some((r) => r.status === "fulfilled" && !r.value) };
    },
  };
}
