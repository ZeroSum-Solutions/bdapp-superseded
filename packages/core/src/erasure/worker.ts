// data-retention.md DR-11, DR-12, DR-19: deletes a customer whose waiting time is over, in two passes, and writes the receipt.
import { CUSTOMER_ERASURE_FINISH_ACTION } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { actionCommand, clockNow } from "../automation/worker-loop.js";
import { pgErrCode, qFirst, safeReport } from "../common.js";
import { only } from "../edge/dispatch-util.js";
import { directDispatch } from "../edge/session.js";
import { eraseCustomer, erasureActorId, type CustomerTrace, type ErasureCounts } from "./customer.js";

/** DR-11: whatever was being saved during the first pass has committed long before the second. The database checks it too. */
export const PASS_GAP_MS = 15 * 60_000;
interface Request {
  readonly tenant_id: string; readonly id: string; readonly contact_id: string; readonly attempts: number;
  readonly first_pass_at: Date | null; readonly last_pass_at: Date | null; readonly trace: CustomerTrace | null; readonly counts: ErasureCounts | null;
}
const COLS = "r.tenant_id, r.id, r.contact_id, r.attempts, r.first_pass_at, r.last_pass_at, r.trace, r.counts";
/** $3 is the claim that a run holds: a later one counted on, and has the request now. */
const HELD = "r.tenant_id=$1 AND r.id=$2 AND r.attempts=$3 AND r.status='erasing'";

/**
 * Takes the longest waiting request, for good: from here on nobody can take it back. The time of the next try moves on with each claim,
 * from 2 minutes to about an hour, so a failure or a crash leaves nothing to clean up, and one bad request holds up no other.
 */
const claim = (tx: Transaction, now: Date) => qFirst<Request>(tx, `UPDATE erasure_requests r SET status='erasing', attempts=r.attempts+1,
    next_attempt_at=$1::timestamptz + interval '2 minutes' * power(2, least(r.attempts, 5))
  WHERE (r.tenant_id, r.id) = (SELECT q.tenant_id, q.id FROM erasure_requests q WHERE q.scope='customer' AND q.status IN ('waiting','erasing')
    AND q.due_at<=$1 AND (q.next_attempt_at IS NULL OR q.next_attempt_at<=$1) ORDER BY q.due_at, q.id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING ${COLS}`, [now]);

/**
 * One pass and what it leaves on the request, together or not at all. Null when another run has the request by now. A second pass that finds a
 * message to somebody else on its way (DR-8) is not the last one: the next try, at the time that the claim set, is.
 */
async function pass(tx: Transaction, r: Request, now: Date): Promise<Request | null> {
  const held = [r.tenant_id, r.id, r.attempts];
  const row = await qFirst<Request>(tx, `SELECT ${COLS} FROM erasure_requests r WHERE ${HELD} FOR UPDATE`, held);
  if (!row) return null;
  const { counts, trace, waiting } = await eraseCustomer(tx, { tenantId: r.tenant_id, contactId: r.contact_id, ...(row.trace ? { known: row.trace } : {}) }, now);
  const total = { ...row.counts };
  for (const [kind, n] of Object.entries(counts)) total[kind] = (total[kind] ?? 0) + n;
  const first = row.first_pass_at === null, last = !first && !waiting;
  return (await qFirst<Request>(tx, `UPDATE erasure_requests r SET counts=$4, trace=$5${first ? ", first_pass_at=$6, next_attempt_at=$7" : last ? ", last_pass_at=$6" : ""} WHERE ${HELD} RETURNING ${COLS}`,
    [...held, JSON.stringify(total), last ? null : JSON.stringify(trace), ...(first ? [now, new Date(now.getTime() + PASS_GAP_MS)] : last ? [now] : [])])) ?? null;
}

export interface ErasureRunSummary { readonly firstPasses: number; readonly finished: number; readonly errors: number; readonly budgetSpent: boolean }
/** DR-19: IDs, the step and a code. An error's own message can hold a value, so it stays out. */
export interface ErasureReport { readonly tenantId: string; readonly requestId: string; readonly step: "first_pass" | "last_pass" | "receipt"; readonly attempts: number; readonly code: string }

export function createErasureWorker(cfg: {
  /** The service role: it reads and changes the customer's rows. `db` is the runtime role, for the receipt. */
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>; readonly db: ScopedDatabase;
  readonly clock: { now(): Date }; readonly generateId: () => string; readonly budgetMs: number; readonly report?: (event: ErasureReport) => void;
}) {
  const now = () => clockNow(cfg.clock);
  /** DR-12. A repeat after a crash gets the stored receipt back, so there is one of them. */
  async function finish(r: Request) {
    await directDispatch({ db: cfg.db, clock: cfg.clock, generateId: cfg.generateId }, r.tenant_id, erasureActorId(r.tenant_id), only(CUSTOMER_ERASURE_FINISH_ACTION))(
      actionCommand(r.tenant_id, CUSTOMER_ERASURE_FINISH_ACTION, "contact", r.contact_id, `erasure:${r.id}:finish`, { requestId: r.id }));
    await cfg.service((tx) => tx.query(`UPDATE erasure_requests r SET status='finished', finished_at=$4, next_attempt_at=NULL WHERE ${HELD}`,
      [r.tenant_id, r.id, r.attempts, now()]));
  }
  return {
    async run(): Promise<ErasureRunSummary> {
      const started = now().getTime(), count = { firstPasses: 0, finished: 0, errors: 0 };
      while (now().getTime() - started < cfg.budgetMs) {
        const r = await cfg.service((tx) => claim(tx, now()));
        if (!r) return { ...count, budgetSpent: false };
        let step: ErasureReport["step"] = r.last_pass_at ? "receipt" : r.first_pass_at ? "last_pass" : "first_pass";
        try {
          const done = r.last_pass_at ? r : await cfg.service((tx) => pass(tx, r, now()));
          if (!done) continue;
          if (step === "first_pass") { count.firstPasses += 1; continue; }
          if (!done.last_pass_at) continue;
          step = "receipt";
          await finish(done);
          count.finished += 1;
        } catch (error) {
          count.errors += 1;
          safeReport(cfg.report, { tenantId: r.tenant_id, requestId: r.id, step, attempts: r.attempts, code: pgErrCode(error) ?? (error instanceof Error ? error.name : "unknown") });
        }
      }
      return { ...count, budgetSpent: true };
    },
  };
}
