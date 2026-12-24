// data-retention.md DR-11, DR-12, DR-14, DR-15, DR-19: deletes a customer or a business whose waiting time is over, in two passes, and
// writes the receipt.
import { BUSINESS_ERASURE_FINISH_ACTION, CUSTOMER_ERASURE_FINISH_ACTION } from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { actionCommand, clockNow } from "../automation/worker-loop.js";
import { pgErrCode, qFirst, safeReport } from "../common.js";
import { only } from "../edge/dispatch-util.js";
import { directDispatch } from "../edge/session.js";
import { beginBusiness, eraseFiles, eraseRows, eraseUsers, retireHosts, type BusinessPorts, type BusinessTrace } from "./business.js";
import { eraseCustomer, erasureActorId, type CustomerTrace, type ErasureCounts } from "./customer.js";

/** DR-11: whatever was being saved during the first pass has committed long before the second. The database checks it too. */
export const PASS_GAP_MS = 15 * 60_000;
interface Request {
  readonly tenant_id: string; readonly id: string; readonly scope: "customer" | "business"; readonly contact_id: string | null; readonly attempts: number;
  readonly first_pass_at: Date | null; readonly last_pass_at: Date | null; readonly trace: unknown; readonly counts: ErasureCounts | null;
}
const COLS = "r.tenant_id, r.id, r.scope, r.contact_id, r.attempts, r.first_pass_at, r.last_pass_at, r.trace, r.counts";
/** $3 is the claim that a run holds: a later one counted on, and has the request now. */
const HELD = "r.tenant_id=$1 AND r.id=$2 AND r.attempts=$3 AND r.status='erasing'";
const claimOf = (r: Request) => [r.tenant_id, r.id, r.attempts];

/**
 * Takes the longest waiting request, for good: from here on nobody can take it back. The time of the next try moves on with each claim,
 * from 2 minutes to about an hour, so a failure or a crash leaves nothing to clean up, and one bad request holds up no other. The deletion
 * of a business ends those of its customers.
 */
const claim = (tx: Transaction, now: Date) => qFirst<Request>(tx, `UPDATE erasure_requests r SET status='erasing', attempts=r.attempts+1,
    next_attempt_at=$1::timestamptz + interval '2 minutes' * power(2, least(r.attempts, 5))
  WHERE (r.tenant_id, r.id) = (SELECT q.tenant_id, q.id FROM erasure_requests q WHERE q.status IN ('waiting','erasing')
    AND q.due_at<=$1 AND (q.next_attempt_at IS NULL OR q.next_attempt_at<=$1)
    AND (q.scope='business' OR NOT EXISTS (SELECT 1 FROM erasure_requests b WHERE b.tenant_id=q.tenant_id AND b.scope='business' AND b.status='erasing'))
    ORDER BY coalesce(q.next_attempt_at, q.due_at), q.id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING ${COLS}`, [now]);

/** The claim is gone: a later run has the request, or it is closed. */
class Lost extends Error {}
/** The request's row, locked, for as long as this run holds it. */
async function held(tx: Transaction, r: Request): Promise<Request> {
  const row = await qFirst<Request>(tx, `SELECT ${COLS} FROM erasure_requests r WHERE ${HELD} FOR UPDATE`, claimOf(r));
  if (!row) throw new Lost();
  return row;
}
const set = async (tx: Transaction, r: Request, sql: string, ...p: unknown[]): Promise<Request> => {
  const row = await qFirst<Request>(tx, `UPDATE erasure_requests r SET ${sql} WHERE ${HELD} RETURNING ${COLS}`, [...claimOf(r), ...p]);
  if (!row) throw new Lost();
  return row;
};
const plus = (before: ErasureCounts | null, more: ErasureCounts) => {
  const total = { ...before };
  for (const [kind, n] of Object.entries(more)) total[kind] = (total[kind] ?? 0) + n;
  return JSON.stringify(total);
};
/** What a pass over a business leaves on the request. The next one comes 15 minutes later. */
const passed = (tx: Transaction, r: Request, now: Date) => r.first_pass_at === null
  ? set(tx, r, "first_pass_at=$4, next_attempt_at=$5", now, new Date(now.getTime() + PASS_GAP_MS)) : set(tx, r, "last_pass_at=$4", now);

/**
 * One pass over a customer and what it leaves on the request, together or not at all. A second pass that finds a message to somebody else on its
 * way (DR-8) is not the last one: the next try, at the time that the claim set, is.
 */
async function customerPass(tx: Transaction, r: Request, now: Date): Promise<Request> {
  const row = await held(tx, r), known = row.trace as CustomerTrace | null, first = row.first_pass_at === null;
  const { counts, trace, waiting } = await eraseCustomer(tx, { tenantId: r.tenant_id, contactId: r.contact_id!, ...(known ? { known } : {}) }, now);
  const last = !first && !waiting, at = first ? [now, new Date(now.getTime() + PASS_GAP_MS)] : last ? [now] : [];
  return set(tx, r, `counts=$4, trace=$5${first ? ", first_pass_at=$6, next_attempt_at=$7" : last ? ", last_pass_at=$6" : ""}`, plus(row.counts, counts), last ? null : JSON.stringify(trace), ...at);
}

export interface ErasureRunSummary { readonly firstPasses: number; readonly finished: number; readonly stopped: number; readonly errors: number; readonly budgetSpent: boolean }
type Step = "first_pass" | "begin" | "rows" | "files" | "last_pass" | "users" | "receipt";
/** DR-19: IDs, the step and a code. An error's own message can hold a value, so it stays out. */
export interface ErasureReport { readonly tenantId: string; readonly requestId: string; readonly step: Step; readonly attempts: number; readonly code: string }
/** `more` is for a later run: this one had no time to finish a business, or a customer's name is on its way in a message. */
type Outcome = "first" | "finished" | "stopped" | "more";

export function createErasureWorker(cfg: {
  /** The service role: it reads and changes the rows. `db` is the runtime role, for the receipt. */
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>; readonly db: ScopedDatabase; readonly business: BusinessPorts;
  readonly clock: { now(): Date }; readonly generateId: () => string; readonly budgetMs: number; readonly report?: (event: ErasureReport) => void;
}) {
  const now = () => clockNow(cfg.clock);
  /** DR-12, DR-15. A repeat after a crash gets the stored receipt back, so there is one of them. */
  async function finish(r: Request): Promise<Outcome> {
    const [action, type, id] = r.scope === "customer" ? [CUSTOMER_ERASURE_FINISH_ACTION, "contact", r.contact_id!] : [BUSINESS_ERASURE_FINISH_ACTION, "tenant", r.tenant_id];
    await directDispatch({ db: cfg.db, clock: cfg.clock, generateId: cfg.generateId }, r.tenant_id, erasureActorId(r.tenant_id), only(action))(
      actionCommand(r.tenant_id, action, type, id, `erasure:${r.id}:finish`, { requestId: r.id }));
    await cfg.service((tx) => set(tx, r, "status='finished', finished_at=$4, trace=NULL, next_attempt_at=NULL", now()));
    return "finished";
  }
  async function customer(r: Request, at: (step: Step) => void): Promise<Outcome> {
    let row = r;
    if (!r.last_pass_at) {
      at(r.first_pass_at ? "last_pass" : "first_pass");
      row = await cfg.service((tx) => customerPass(tx, r, now()));
      if (!r.first_pass_at) return "first";
      if (!row.last_pass_at) return "more";
    }
    at("receipt");
    return finish(row);
  }
  async function business(r: Request, at: (step: Step) => void, inTime: () => boolean): Promise<Outcome> {
    const t = r.tenant_id, { files, users } = cfg.business;
    const more = async (): Promise<Outcome> => { await cfg.service((tx) => set(tx, r, "next_attempt_at=$4", now())); return "more"; };
    let row = r;
    if (!r.trace) {
      at("begin");
      row = await cfg.service(async (tx) => {
        await held(tx, r);
        const start = await beginBusiness(tx, t);
        if ("stop" in start) return set(tx, r, "status='stopped', stop_reason=$4, finished_at=$5, next_attempt_at=NULL", start.stop, now());
        // Its first step takes everybody's way in, together with the check: what that found and kept stays true.
        return set(tx, r, "trace=$4, counts=$5", JSON.stringify(start.trace), plus(r.counts, await eraseRows(tx, t, now())));
      });
      if (!row.trace) return "stopped";
    }
    const trace = row.trace as BusinessTrace;
    if (!r.last_pass_at) {
      at("files"); await retireHosts(files, trace.hosts);
      at("rows");
      for (let left = true; left;) {
        if (!inTime()) return more();
        left = await cfg.service(async (tx) => {
          const { counts } = await held(tx, r), gone = await eraseRows(tx, t, now());
          await set(tx, r, "counts=$4", plus(counts, gone));
          return Object.keys(gone).length > 0;
        });
      }
      at("files");
      for (let gone = await eraseFiles(files, t); gone > 0; gone = await eraseFiles(files, t)) {
        await cfg.service(async (tx) => set(tx, r, "counts=$4", plus((await held(tx, r)).counts, { files: gone })));
        if (!inTime()) return more();
      }
      row = await cfg.service((tx) => passed(tx, r, now()));
      if (!r.first_pass_at) return "first";
    }
    at("users");
    const gone = await eraseUsers(cfg.service, users, t, trace.users);
    row = await cfg.service(async (tx) => set(tx, r, "counts=$4", plus((await held(tx, r)).counts, gone > 0 ? { users: gone } : {})));
    at("receipt");
    return finish(row);
  }
  return {
    async run(): Promise<ErasureRunSummary> {
      const started = now().getTime(), inTime = () => now().getTime() - started < cfg.budgetMs, count = { firstPasses: 0, finished: 0, stopped: 0, errors: 0 };
      while (inTime()) {
        const r = await cfg.service((tx) => claim(tx, now()));
        if (!r) return { ...count, budgetSpent: false };
        let step: Step = "receipt";
        const at = (next: Step) => { step = next; };
        try {
          const outcome = await (r.scope === "customer" ? customer(r, at) : business(r, at, inTime));
          if (outcome === "first") count.firstPasses += 1; else if (outcome !== "more") count[outcome] += 1;
        } catch (error) {
          if (error instanceof Lost) continue;
          count.errors += 1;
          safeReport(cfg.report, { tenantId: r.tenant_id, requestId: r.id, step, attempts: r.attempts, code: pgErrCode(error) ?? (error instanceof Error ? error.name : "unknown") });
        }
      }
      return { ...count, budgetSpent: true };
    },
  };
}
