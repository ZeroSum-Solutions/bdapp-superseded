// data-retention.md DR-17: what ends by age alone. Empties what a row kept only for retries, and removes the users of sign-ups that nobody finished.
import { MESSAGE_SEND_REQUESTED, ORDER_REPLY_DRAFT_ACTION } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { clockNow } from "../automation/worker-loop.js";
import { pgErrCode, qAll, qHit, safeReport } from "../common.js";
import { ERASED, blankText } from "./blank.js";
import { emptiedResult } from "./customer.js";

const DAY_MS = 86_400_000;
export const RETENTION_DAYS = Object.freeze({ copies: 90, signUps: 30 });
/** Rows of one kind in one transaction. */
export const COPIES_PER_STEP = 500;

/** Not over yet: an owner can hold one for as long as they like, and one that the worker gave up on without an answer waits for an operator (delivery.md D-7, D-8). */
const open = (d: string) => `(${d}.status IN ('pending','leased','uncertain') OR ${d}.outcome_unknown OR ${d}.final_reason IS NOT DISTINCT FROM 'worker_error')`;
/** What a message still needs until then: its event, its action and its body. */
const unsettled = (action: string) => `EXISTS (SELECT 1 FROM outbox e LEFT JOIN message_deliveries d ON d.tenant_id=e.tenant_id AND d.action_id=e.action_id
  WHERE e.tenant_id=x.tenant_id AND e.action_id=${action} AND e.event_type='${MESSAGE_SEND_REQUESTED}' AND (e.processed_at IS NULL OR ${open("d")}))`;
/** Rows that another transaction has are left for the next run. */
const oldest = (table: string, columns: string, keep = "") =>
  `SELECT x.tenant_id, x.id, ${columns} FROM ${table} x WHERE x.text_erased_at IS NULL AND x.created_at<$1 ${keep} ORDER BY x.created_at LIMIT ${COPIES_PER_STEP} FOR UPDATE OF x SKIP LOCKED`;
/** A key that somebody chose can hold an address or a number, and nothing about it says whose. */
const named = (key: string) => key.includes("@") || /\+[0-9]{8,15}(?![0-9])/.test(key);
const update = async (tx: Transaction, sql: string, ...p: unknown[]) => (await tx.query(sql, p)).rowCount ?? 0;

interface Row { readonly tenant_id: string; readonly id: string; readonly payload: unknown }
/** Each empties up to one step of its kind that is older than `before`, and answers how many. */
const STEPS = {
  /** DR-1: the receipt stays. So does what is still read: an order reply's draft, by which a store names it (C-34), and the answers that a setup was made from. */
  async actions(tx: Transaction, before: Date, now: Date) {
    const rows = await qAll<Row & { type: string; key: string; result: unknown }>(tx, oldest("actions", "x.action_type AS type, x.idempotency_key AS key, x.payload, x.result",
      `AND NOT (x.action_type='${ORDER_REPLY_DRAFT_ACTION}' AND x.result->>'connectionId' IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM tenant_setups s WHERE s.tenant_id=x.tenant_id AND s.action_id=x.id) AND NOT ${unsettled("x.id")}`), [before]);
    return update(tx, `UPDATE actions a SET idempotency_key=n.key, payload=n.payload, result=n.result, text_erased_at=$2
        FROM jsonb_to_recordset($1::jsonb) AS n(tenant_id uuid, id uuid, key text, payload jsonb, result jsonb) WHERE a.tenant_id=n.tenant_id AND a.id=n.id`,
    JSON.stringify(rows.map((r) => ({ tenant_id: r.tenant_id, id: r.id, key: named(r.key) ? `redacted:${r.id}` : r.key, payload: blankText(r.payload), result: emptiedResult(r) }))), now);
  },
  /** The numbers and IDs stay, so a deal that is won later still finds what it was worth (activepieces.md W-4). */
  async events(tx: Transaction, before: Date, now: Date) {
    const rows = await qAll<Row>(tx, oldest("outbox", "x.payload", `AND NOT ${unsettled("x.action_id")}`), [before]);
    return update(tx, `UPDATE outbox o SET payload=n.payload, text_erased_at=$2
        FROM jsonb_to_recordset($1::jsonb) AS n(tenant_id uuid, id uuid, payload jsonb) WHERE o.tenant_id=n.tenant_id AND o.id=n.id`,
    JSON.stringify(rows.map((r) => ({ tenant_id: r.tenant_id, id: r.id, payload: blankText(r.payload) }))), now);
  },
  /** The reply in the Inbox is the customer's record and stays, and so does the address: a later deletion finds the customer's older ones here (DR-7). */
  messages: (tx: Transaction, before: Date, now: Date) => update(tx, `WITH n AS (${oldest("message_deliveries", "NULL", `AND NOT ${open("x")}`)})
    UPDATE message_deliveries d SET subject=NULL, body='${ERASED}', last_error=NULL, text_erased_at=$2,
      request=CASE WHEN d.request IS NULL THEN NULL ELSE '{"subject":null,"text":"${ERASED}","headers":{}}'::json END FROM n WHERE d.tenant_id=n.tenant_id AND d.id=n.id`, before, now),
  webhooks: (tx: Transaction, before: Date, now: Date) => update(tx, `WITH n AS (${oldest("webhook_deliveries", "NULL", "AND x.status IN ('delivered','dead')")})
    UPDATE webhook_deliveries d SET body='{}'::json, last_error=NULL, text_erased_at=$2 FROM n WHERE d.tenant_id=n.tenant_id AND d.id=n.id`, before, now),
};
type Kind = keyof typeof STEPS;

/** The users that a sign-up made (sign-up.md SU-4). `unused`: nobody ever signed in as them, and nobody asked for a link since `before`. */
export interface SignUpUsers {
  /** Not more often than it is worth: each look asks the sign-in service for every user. */
  due(): Promise<boolean>;
  /** Fails when `inTime` says no before it has seen them all. */
  unused(before: Date, inTime: () => boolean): Promise<readonly { readonly id: string; readonly email: string }[]>;
  /** Looks again first, because the person may have followed the link just now. False when they have. */
  remove(id: string, before: Date): Promise<boolean>;
}
export interface RetentionSummary { readonly emptied: number; readonly signUps: number; readonly errors: number }
/** DR-19: the kind and a code. An error's own message can hold a value, so it stays out. */
export interface RetentionReport { readonly step: Kind | "sign_ups"; readonly code: string }

export function createRetentionWorker(cfg: {
  /** The service role: the rows are of every business. */
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>; readonly signUps: SignUpUsers; readonly clock: { now(): Date };
  readonly days?: { readonly copies: number; readonly signUps: number }; readonly report?: (event: RetentionReport) => void;
}) {
  const now = () => clockNow(cfg.clock), days = cfg.days ?? RETENTION_DAYS, ago = (n: number) => new Date(now().getTime() - n * DAY_MS);
  return {
    async run(budgetMs: number): Promise<RetentionSummary> {
      const started = now().getTime(), inTime = () => now().getTime() - started < budgetMs;
      let [emptied, signUps, errors] = [0, 0, 0];
      const attempt = async (step: RetentionReport["step"], work: () => Promise<void>) => {
        if (!inTime()) return;
        try { await work(); } catch (error) {
          errors += 1; safeReport(cfg.report, { step, code: pgErrCode(error) ?? (error instanceof Error ? error.name : "unknown") });
        }
      };
      for (const kind of Object.keys(STEPS) as Kind[]) await attempt(kind, async () => {
        for (let n = COPIES_PER_STEP; n === COPIES_PER_STEP && inTime();) emptied += n = await cfg.service((tx) => STEPS[kind](tx, ago(days.copies), now()));
      });
      await attempt("sign_ups", async () => {
        if (!await cfg.signUps.due()) return;
        const before = ago(days.signUps);
        for (const { id, email } of await cfg.signUps.unused(before, inTime)) {
          if (!inTime()) return;
          // Somebody invited them since, or an operator made a business for them: they will sign in as this user.
          const expected = await cfg.service((tx) => qHit(tx, `SELECT 1 FROM tenant_members WHERE user_id=$1 OR lower(email)=lower($2)
            UNION ALL SELECT 1 FROM tenants WHERE provisioning_owner_email=lower($2) LIMIT 1`, [id, email]));
          if (!expected && await cfg.signUps.remove(id, before)) signUps += 1;
        }
      });
      return { emptied, signUps, errors };
    },
  };
}
