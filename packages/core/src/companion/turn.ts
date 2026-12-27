// The companion's turn (companion.md CP-1..CP-17): one intent in, one line of text and cards out. Nothing here approves or sends.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { agentStopStatus } from "../agents/index.js";
import { countPendingApprovals, listApprovals } from "../approvals/reads.js";
import { DAY_MS, offsetAt } from "../booking/time-zone.js";
import { approvalReq, keyedEnvelope, mustFind, parseKey } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import type { ReplyFlowHost } from "../edge/reply-flow.js";
import { homeBriefing } from "../home/briefing.js";
import { dayRange, firstInstantAtOrAfter } from "../home/week.js";
import { currentEmail, draftReply, openSendApproval, openSendApprovals, SEND_REPLY_ACTION } from "../inbox/index.js";
import type { MemberAccess } from "../members/access.js";
import { listBookings } from "../reads/booking.js";
import { homeResults } from "../reads/home.js";
import { countWaitingThreads, customerThreadId, hasCustomerThread, latestThreads, loadReply } from "../reads/inbox.js";
import { companionModelState, hasAgreed } from "./agreement.js";
import { customerById, customersNamed, isNamed, type Customer } from "./customers.js";
import { askCompanionModel, termsOf, type CompanionModelHost } from "./model.js";
import { matchPhrase } from "./phrases.js";

export interface CompanionHost extends Pick<ReplyFlowHost, "tenantId" | "actorId" | "run" | "read"> {
  readonly on: boolean; readonly nowDate: () => Date;
  /** CP-13: there only while `COMPANION_MODEL=on`. */
  readonly model?: CompanionModelHost;
  readonly readSnap: <T>(p: C.Permission | null, work: (tx: Transaction, a: MemberAccess) => Promise<T>) => Promise<T>;
}
type IntentOf<K extends C.CompanionIntentKind> = Extract<C.CompanionIntent, { kind: K }>;
type Said = Omit<C.CompanionAnswer, "intent" | "reportId">;
interface Turn {
  readonly key: string; readonly zone: string; readonly role: C.MemberRole; readonly about: string | null; readonly tapped: boolean;
  /** CP-15: a model read the sentence, so a write becomes a button. */
  readonly fromModel: boolean;
}

/** CP-4. `null`: every member, with their own requests only where the read says so. */
const NEEDS: Readonly<Record<C.CompanionIntentKind, C.Permission | null>> = Object.freeze({
  help: null, approvals: null, briefing: "inbox.drafts", inbox: "inbox.drafts", bookings: "calendar", results: "reports",
  customer: "customers", agents: "inbox.drafts", stop_agents: "inbox.drafts", draft_reply: "inbox.drafts", undo_draft: "inbox.drafts",
});
const NAME_LIMIT = C.COMPANION_CHOICES_MAX + 1;
const NOT_ALLOWED = "Your role does not allow that. Ask an owner.";
const NO_CUSTOMER = "That customer is not in your list.";
const READ_ONLY = "Your plan is read-only, so nothing was saved.";
const UNDO_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  not_drafter: "Another member wrote that reply, so you can't undo it.", not_draft: "That reply is no longer a draft, so there is nothing to undo.",
  send_approved: "The send was already approved, so the reply can't be undone.",
  asked_by_other: "Another member asked to send that reply. Only they or an owner can take it back.",
  proposal_changed: "That reply changed just now. Look at it again first.",
});
const say = (text: string, ...cards: C.CompanionCard[]): Said => ({ text, cards });
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const reasonOf = (e: unknown): string | null =>
  e instanceof C.Conflict && typeof e.details.reason === "string" ? e.details.reason : null;
const customerLabel = (c: Customer) => {
  const contact = c.email ?? c.phone;
  return contact === null || contact === c.name ? c.name : `${c.name}, ${contact}`;
};

export function createCompanionMethods(host: CompanionHost) {
  const { tenantId, actorId, run, read, readSnap, nowDate } = host;
  const keyFor = (key: string) => `companion:write:${derivedId(tenantId, actorId, key)}`;
  /** CP-8: the target of a write is part of its binding, so another kind of write under one key shows as a mismatch. */
  const write = async (cmd: C.ActionCommand) => {
    try { return await run(cmd); }
    catch (e) { throw e instanceof C.BindingMismatch ? new C.IdempotencyConflict() : e; }
  };

  const help = (role: C.MemberRole, text: string): Said => {
    const intents: [string, C.CompanionIntent][] = [["Show my briefing", { kind: "briefing" }], ["Who is waiting for a reply?", { kind: "inbox" }],
      ["What needs approval?", { kind: "approvals" }], ["Bookings today", { kind: "bookings", day: "today" }],
      C.roleCan(role, "reports") ? ["This week's results", { kind: "results" }] : ["Are the agents running?", { kind: "agents" }]];
    return say(text, { kind: "choice", body: null, choices: intents.map(([label, intent]) => ({ label, intent })) });
  };
  const HOW = "You can ask for these, name a customer (\"show Uma\"), or write a reply (\"tell Uma: your ring is ready\").";

  const briefing = async (zone: string): Promise<Said> => {
    const now = nowDate(); // Before the snapshot, as Home reads it (inbox-home.md H-10).
    const b = await readSnap("inbox.drafts", (tx, a) => homeBriefing(tx, tenantId, a, zone, now));
    return say(C.briefingText(b), { kind: "briefing", briefing: b });
  };
  const approvals = (): Promise<Said> => readSnap(null, async (tx, a) => {
    const now = nowDate(), all = C.roleCan(a.role, "approve"), own = all ? null : actorId;
    const { pending } = await countPendingApprovals(tx, tenantId, now, own);
    if (pending === 0) return say("Nothing waits for approval.");
    const { items } = await listApprovals(tx, tenantId, { limit: C.COMPANION_APPROVALS_SHOWN, offset: 0, status: "pending" }, now, own);
    return say(all ? `${count(pending, "approval waits", "approvals wait")} for you. Only a tap on the exact card approves.`
      : `${count(pending, "request of yours waits", "requests of yours wait")} for an owner. Only an owner's tap on the exact card approves.`,
    { kind: "approvals", pending, ids: items.map((i) => i.id) });
  });
  const inbox = (): Promise<Said> => readSnap("inbox.drafts", async (tx) => {
    const threads = await latestThreads(tx, tenantId, C.COMPANION_THREADS_SHOWN);
    if (threads.length === 0) return say("Your inbox is empty.");
    const waiting = await countWaitingThreads(tx, tenantId);
    return say(waiting === 0 ? "No conversation waits for you. These are the latest."
      : `${count(waiting, "conversation waits", "conversations wait")} for you.`, { kind: "threads", waiting, threads });
  });
  const bookings = (day: C.CompanionDay, zone: string): Promise<Said> => read("calendar", async (tx) => {
    const today = dayRange(nowDate().getTime(), zone);
    const { from, to } = day === "today" ? today : day === "tomorrow" ? dayRange(today.to, zone) : { from: today.from,
      to: firstInstantAtOrAfter(zone, Math.floor((today.from + offsetAt(zone, today.from)) / DAY_MS) * DAY_MS + 7 * DAY_MS) };
    const shown = await listBookings(tx, tenantId, { limit: C.COMPANION_BOOKINGS_SHOWN, offset: 0, status: "confirmed",
      from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    const when = day === "week" ? "in the next 7 days" : day, n = shown.items.length, more = shown.nextOffset !== null;
    return say(n === 0 ? `No bookings ${when}.` : more ? `The first ${n} bookings ${when}.` : `${count(n, "booking", "bookings")} ${when}.`,
      ...(n === 0 ? [] : [{ kind: "bookings" as const, day, bookings: shown.items, more }]));
  });
  const results = (zone: string): Promise<Said> => read("reports", async (tx) => {
    const r = await homeResults(tx, tenantId, C.resultsQuerySchema.parse({ zone }), nowDate().getTime());
    return say(`This week: ${count(r.leads.thisWeek, "new lead", "new leads")}, ${count(r.bookings.thisWeek, "booking", "bookings")} and ${
      count(r.wonDeals.thisWeek, "won deal", "won deals")}.`, { kind: "results", results: r });
  });
  const agentsNow = (): Promise<Said> => read("inbox.drafts", async (tx, a) => {
    const s = await agentStopStatus(tx, tenantId);
    const held = s.heldCount === 0 ? "" : ` ${count(s.heldCount, "message is", "messages are")} held.`;
    return say(`Your agents are ${s.stopped ? "stopped" : "running"}.${held}`, { kind: "agents", stopped: s.stopped, revision: s.revision,
      since: s.stopped ? s.stoppedAt : null, heldCount: s.heldCount, canStop: !s.stopped, canResume: s.stopped && C.roleCan(a.role, "agents") });
  });
  const askToStop = (): Said => say("Do you want to stop all your agents? Nothing is stopped yet.",
    { kind: "choice", body: null, choices: [{ label: "Stop all agents", intent: { kind: "stop_agents" } }] });
  const stopAgents = async (key: string): Promise<Said> => {
    const { id: _id, ...rest } = keyedEnvelope(tenantId, keyFor(key), "agent_settings", tenantId);
    await write({ actionType: C.TENANT_STOP_ACTION, ...rest, payload: {} });
    return agentsNow(); // From the records, so a retry after a resume does not claim a stop (CP-10).
  };

  type Found = { readonly one: Customer; readonly full: boolean } | { readonly many: readonly Customer[] } | { readonly text: string };
  const find = async (tx: Transaction, who: IntentOf<"customer"> | IntentOf<"draft_reply">, about: string | null): Promise<Found> => {
    if (who.name === undefined) {
      const id = who.contactId ?? about;
      if (id === null) return { text: "Which customer? Say their name." };
      const one = await customerById(tx, tenantId, id);
      return one ? { one, full: true } : { text: NO_CUSTOMER };
    }
    const hits = await customersNamed(tx, tenantId, who.name, NAME_LIMIT);
    if (hits.length === 0) return { text: `No customer is called “${who.name}”.` };
    if (hits.length === 1) return { one: hits[0]!, full: hits[0]!.full };
    return hits.length === NAME_LIMIT ? { text: `More than ${C.COMPANION_CHOICES_MAX} customers match “${who.name}”. Give more of the name.` } : { many: hits };
  };
  const customer = (intent: IntentOf<"customer">, t: Turn): Promise<Said> => read("customers", async (tx, a) => {
    const found = await find(tx, intent, t.about);
    if ("text" in found) return say(found.text);
    if ("many" in found) return say("Which customer do you mean?", { kind: "choice", body: null,
      choices: found.many.map((c) => ({ label: customerLabel(c), intent: { kind: "customer", contactId: c.id } })) });
    const { id, name, email, phone } = found.one;
    const next = C.roleCan(a.role, "calendar") ? (await listBookings(tx, tenantId,
      { limit: 1, offset: 0, status: "confirmed", contactId: id, from: nowDate().toISOString() })).items[0] ?? null : null;
    const thread = C.roleCan(a.role, "inbox.drafts") && await hasCustomerThread(tx, tenantId, id);
    return say(`This is ${name}.`, { kind: "customer", contactId: id, name, email, phone, nextBooking: next, threadId: thread ? customerThreadId(id) : null });
  });

  /** What the records say about a reply now (CP-8, CP-10): a retry never repeats an older answer. */
  const draftNow = (replyId: string, undone = false): Promise<Said> => read("inbox.drafts", async (tx, a) => {
    const reply = mustFind(await loadReply(tx, tenantId, replyId)), approver = C.roleCan(a.role, "approve");
    const all = reply.status === "draft" ? await openSendApprovals(tx, tenantId, replyId, nowDate()) : [];
    const open = all.find((o) => o.status === "approved") ?? all[0];
    const name = (await customerById(tx, tenantId, reply.contactId))?.name ?? "Customer", waiting = open?.status === "pending";
    const thread = await hasCustomerThread(tx, tenantId, reply.contactId);
    const canUndo = reply.status === "draft" && reply.draftedBy.userId === actorId
      && all.every((o) => o.status !== "approved" && (approver || o.requestedBy === actorId));
    const text = reply.status === "discarded" ? `The reply to ${name} was discarded. Nothing was sent.`
      : reply.status === "approved" ? `The reply to ${name} is approved and on its way out.`
        : reply.status === "sent" ? `The reply to ${name} was sent.`
          : reply.status === "failed" ? `The reply to ${name} could not be sent.`
            : undone ? `The reply to ${name} is still a draft.`
              : waiting ? `Saved a reply to ${name}. Nothing is sent until ${approver ? "you approve" : "an owner approves"} it.`
                : open ? `The reply to ${name} is approved but not sent yet. Open it to finish.`
                  : `Saved a reply to ${name}, but it does not wait for approval yet. Open it to finish.`;
    return say(text, { kind: "draft", replyId, contactId: reply.contactId, name, threadId: thread ? customerThreadId(reply.contactId) : null,
      subject: reply.subject, body: reply.body, status: reply.status, waiting, canUndo });
  });
  const draft = async (intent: IntentOf<"draft_reply">, t: Turn): Promise<Said> => {
    const replyId = derivedId(tenantId, actorId, t.key, "companion-reply");
    const target = await read("inbox.drafts", async (tx, a): Promise<{ contactId: string } | { said: Said }> => {
      if (intent.name !== undefined && !C.roleCan(a.role, "customers")) return { said: say(NOT_ALLOWED) };
      // Read before the draft: a twin of this call that commits in between then shows its draft too.
      const used = (await tx.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, keyFor(t.key)])).rows.length > 0;
      // CP-8: the stored draft first, so a customer who got the same name meanwhile changes nothing.
      const stored = await loadReply(tx, tenantId, replyId);
      if (stored) {
        const same = intent.name === undefined ? (intent.contactId ?? t.about)?.toLowerCase() === stored.contactId
          : await isNamed(tx, tenantId, stored.contactId, intent.name);
        if (!same) throw new C.IdempotencyConflict();
        return { contactId: stored.contactId };
      }
      // The key made another kind of write before: refused here too, because a name would only lead to a question.
      if (used) throw new C.IdempotencyConflict();
      const found = await find(tx, intent, t.about);
      if ("text" in found) return { said: say(found.text) };
      const confirm = (text: string, all: readonly Customer[]) => ({ said: say(text, { kind: "choice", body: intent.body,
        choices: all.map((c) => ({ label: customerLabel(c), intent: { kind: "draft_reply", contactId: c.id, body: intent.body } })) }) });
      if ("many" in found) return confirm("Which customer is this reply for? Nothing is saved yet.", found.many);
      if ((await currentEmail(tx, tenantId, found.one.id)) === null)
        return { said: say(`${found.one.name} has no email address, so a reply can't be sent. Nothing was saved.`) };
      // CP-6: only a button that carries the customer confirms them. CP-15: what a model read is always asked first.
      return (t.tapped && intent.contactId !== undefined) || (!t.fromModel && C.roleCan(a.role, "approve") && found.full) ? { contactId: found.one.id }
        : confirm(`Is this reply for ${found.one.name}? Nothing is saved yet.`, [found.one]);
    });
    if ("said" in target) return target.said;
    const { id: _id, ...rest } = keyedEnvelope(tenantId, keyFor(t.key), "inbox_reply", replyId);
    await draftReply({ actionType: "inbox.reply.draft", ...rest,
      payload: { replyId, contactId: target.contactId, subject: null, body: intent.body } }, { dispatch: write });
    await propose(replyId);
    return draftNow(replyId);
  };
  /** The second step of a draft. A retry makes it when it is missing, and never twice (CP-8). */
  const propose = async (replyId: string): Promise<void> => {
    const { id, ...rest } = keyedEnvelope(tenantId, `companion:propose:${replyId}`, "approval");
    const reply = await read("inbox.drafts", async (tx) => {
      const r = mustFind(await loadReply(tx, tenantId, replyId));
      const asked = (await tx.query("SELECT 1 FROM approvals WHERE tenant_id=$1 AND id=$2", [tenantId, id])).rows.length > 0;
      return r.status === "draft" && !asked && !(await openSendApproval(tx, tenantId, replyId, nowDate())) ? r : null;
    });
    if (!reply) return;
    const req = approvalReq(SEND_REPLY_ACTION, "inbox_reply", replyId, { replyId }, `Send the reply "${reply.subject}"`);
    try { await run({ actionType: "approval.request", ...rest, payload: { approvalId: id, ...req } }); }
    // The draft is saved: what refused its proposal, such as a discard in between, is told from the records.
    catch (e) { if (!(e instanceof C.Conflict)) throw e; }
  };
  const undo = async (replyId: string, key: string): Promise<Said> => {
    const { id: _id, ...rest } = keyedEnvelope(tenantId, keyFor(key), "inbox_reply", replyId);
    try { await write({ actionType: C.UNDO_REPLY_ACTION, ...rest, payload: { replyId } }); }
    catch (e) {
      const reason = reasonOf(e);
      if (e instanceof C.TenantDenied) return say("That reply is not here any more.");
      if (reason !== null && Object.hasOwn(UNDO_REFUSALS, reason)) return say(UNDO_REFUSALS[reason]!);
      throw e;
    }
    return draftNow(replyId, true);
  };

  const act = (intent: C.CompanionIntent, t: Turn): Said | Promise<Said> => {
    switch (intent.kind) {
      case "help": return help(t.role, HOW);
      case "briefing": return briefing(t.zone);
      case "approvals": return approvals();
      case "inbox": return inbox();
      case "bookings": return bookings(intent.day, t.zone);
      case "results": return results(t.zone);
      case "customer": return customer(intent, t);
      case "agents": return agentsNow();
      case "stop_agents": return t.fromModel ? askToStop() : stopAgents(t.key);
      case "draft_reply": return draft(intent, t);
      case "undo_draft": return undo(intent.replyId, t.key);
    }
  };
  const answer = (intent: C.CompanionIntentKind | null, said: Said, reportId?: string): C.CompanionAnswer => {
    const parsed = C.companionAnswerSchema.safeParse({ intent, ...said, ...(reportId === undefined ? {} : { reportId }) });
    // Fixed words only: a schema message could repeat what a customer wrote (CP-12).
    if (!parsed.success) throw new Error("The companion's answer does not fit its schema");
    return parsed.data;
  };
  return {
    companionStatus: (): Promise<C.CompanionStatus> => read(null, async (tx, a) => ({ on: host.on,
      ...(host.on && host.model ? { model: { ...termsOf(host.model), agreed: await hasAgreed(tx, tenantId, a.memberId, termsOf(host.model)),
        state: await companionModelState(tx, tenantId, false) } } : {}) })),
    async companionTurn(body: unknown, rawKey: unknown): Promise<C.CompanionAnswer> {
      if (!host.on) throw new C.NotFound();
      const key = parseKey(rawKey), parsed = C.companionTurnRequestSchema.safeParse(body);
      if (!parsed.success) throw new C.ValidationFailed("Invalid request"); // Fixed words: an issue can repeat a field name of the caller (CP-12).
      const req = parsed.data;
      const { role, memberId } = await read(null, async (_tx, a) => a);
      const about = "say" in req ? req.about ?? null : null;
      const match = "intent" in req ? { intent: req.intent } : matchPhrase(req.say, about !== null);
      if (match !== null && !("intent" in match)) return answer(match.kind, say(match.text));
      // CP-13: a model is asked only for what no phrase understood.
      const asked = match === null && "say" in req && host.model
        ? await askCompanionModel(host.model, tenantId, { actorId, memberId, key, say: req.say, zone: req.zone, onScreen: about !== null }, nowDate) : null;
      const intent = match?.intent ?? asked?.intent ?? null, reportId = asked?.reportId;
      if (intent === null) return answer(null, help(role, `I didn't understand that. ${HOW}`), reportId);
      const needs = NEEDS[intent.kind];
      if (needs !== null && !C.roleCan(role, needs)) return answer(intent.kind, say(NOT_ALLOWED), reportId);
      try {
        return answer(intent.kind, await act(intent, { key, zone: req.zone, role, about, tapped: "intent" in req, fromModel: asked !== null }), reportId);
      } catch (e) {
        if (reasonOf(e) === "plan_read_only") return answer(intent.kind, say(READ_ONLY), reportId);
        throw e;
      }
    },
  };
}
