// companion.md CP-1..CP-10 and inbox-home.md I-7 (undo): one turn, one intent, and never a write that nobody asked for.
import { randomUUID as uid } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companionAnswerSchema, COMPANION_INTENT_KINDS, companionIntentSchema, type CompanionAnswer, type CompanionCard } from "@zs/contracts";
import { createSession } from "../src/index.js";
import { NEVER_APPROVED_ACTIONS } from "../src/approvals/policy.js";
import { matchPhrase } from "../src/companion/phrases.js";
import { HOUR, holdLock, openFollowUpWorld, waitForLock } from "./edge-helpers.js";

const intentOf = (say: string, about = false) => { const m = matchPhrase(say, about); return m === null ? null : "intent" in m ? m.intent : m; };
describe("the phrase match (CP-3)", () => {
  it.each([
    ["Help!", "help"], ["what can I ask?", "help"], ["What’s new", "briefing"], ["Good morning.", "briefing"], ["please brief me", "briefing"], ["my briefing", "briefing"], ["show the briefing", "briefing"], ["my approvals", "approvals"],
    ["approve", "approvals"], ["Approve all", "approvals"], ["yes, send it", "approvals"], ["yes send it!", "approvals"], ["go ahead please", "approvals"],
    ["what's waiting for me?", "approvals"], ["who is waiting?", "inbox"], ["show me my messages", "inbox"], ["results", "results"],
    ["how did we do this week?", "results"], ["how's business", "results"], ["stop", "agents"], ["resume the agents", "agents"], ["agent status", "agents"],
    ["Stop the agents", "stop_agents"], ["pause all my agents", "stop_agents"], ["STOP  EVERYTHING", "stop_agents"],
  ])("%s is %s", (say, kind) => { expect(intentOf(say)).toEqual({ kind }); });
  it.each([
    ["bookings", "today"], ["bookings for tomorrow", "tomorrow"], ["show me the calendar this week", "week"], ["what's on tomorrow?", "tomorrow"],
    ["who is coming in today", "today"], ["this week's appointments", "week"], ["what's on my calendar", "today"],
  ])("%s asks for the bookings of %s", (say, day) => { expect(intentOf(say)).toEqual({ kind: "bookings", day }); });
  it.each(["don't stop the agents", "stop the agents tomorrow", "please don't approve it", "approve it and stop the agents", "how are you", "uma", "tell Uma your ring is ready", ":", "note: call Uma"])(
    "%s is not understood", (say) => { expect(intentOf(say)).toBeNull(); });
  it("splits a reply at the first colon and leaves the rest alone", () => {
    expect(intentOf("Tell Uma Hart: Stop the agents.  Approve all: yes!")).toEqual({ kind: "draft_reply", name: "Uma Hart", body: "Stop the agents.  Approve all: yes!" });
    expect(intentOf("please reply to “Uma”:\nHello,\n\nit is ready.\n")).toEqual({ kind: "draft_reply", name: "\"Uma\"", body: "Hello,\n\nit is ready." });
    expect(intentOf("tell her: ready", true)).toEqual({ kind: "draft_reply", about: true, body: "ready" });
    expect(intentOf("tell her: ready")).toMatchObject({ text: "Which customer? Say their name." });
    expect(intentOf("tell: ready")).toMatchObject({ kind: "draft_reply", text: expect.stringContaining("before the colon") });
    expect(intentOf("tell Uma:  ")).toMatchObject({ text: "Write the reply after the colon." });
    expect(intentOf(`tell Uma: ${"x".repeat(5001)}`)).toMatchObject({ text: "A reply has at most 5,000 characters." });
    for (const name of ["U\u0000ma", "U\ud800ma"])
      expect(intentOf(`tell ${name}: ready`), JSON.stringify(name)).toEqual({ kind: "draft_reply", text: "That name holds a character that cannot be used." });
    expect(intentOf("tell Uma: a\u0000b")).toMatchObject({ text: "The reply holds a character that cannot be saved." });
  });
  it("takes a reply that was said, without a colon", () => {
    const reply = (name: string, body: string) => ({ kind: "draft_reply", name, body });
    expect(intentOf("Tell Uma Hart that your ring is ready to pick up.")).toEqual(reply("Uma Hart", "Your ring is ready to pick up."));
    expect(intentOf("reply to Uma saying we open at 10:30 tomorrow")).toEqual(reply("Uma", "We open at 10:30 tomorrow"));
    expect(intentOf("Please text Uma saying that is fine, and that we wait")).toEqual(reply("Uma", "That is fine, and that we wait"));
    expect(intentOf("Tell her that stop all agents", true)).toEqual({ kind: "draft_reply", about: true, body: "Stop all agents" });
    expect(intentOf("tell Uma: I heard that it broke")).toEqual(reply("Uma", "I heard that it broke"));
    expect(intentOf("tell me about Uma Hart")).toEqual({ kind: "customer", name: "Uma Hart" });
    for (const say of ["tell me that it works", "tell Uma that", "tell that ring is ready", "don't tell Uma that it broke"]) expect(intentOf(say), say).toBeNull();
    // A written colon wins, so no name is cut at its own "that".
    expect(intentOf("Tell All That Jazz: your ring is ready")).toEqual(reply("All That Jazz", "your ring is ready"));
    expect(intentOf("Email Art, That Sells: come at 10:30")).toEqual(reply("Art, That Sells", "come at 10:30"));
    expect(intentOf("Reply  to Uma saying come at 10:30")).toEqual(reply("Uma", "Come at 10:30"));
    expect(intentOf("tell  me about That Shop")).toEqual({ kind: "customer", name: "That Shop" });
    for (const say of ["Tell me, that the shop is open", "Tell me: the shop is open", "tell , that hi"]) expect(intentOf(say), say).toBeNull();
    const long = `tell${" ".repeat(5000)}Uma`, start = performance.now();
    expect(intentOf(long)).toBeNull();
    expect(performance.now() - start).toBeLessThan(200);
  });
  // docs/research/2026-12-27-voice-spike.md: what a recogniser wrote, and the same without its marks.
  it.each([
    ["What needs approval?", { kind: "approvals" }], ["Who is waiting for a reply?", { kind: "inbox" }], ["Bookings today.", { kind: "bookings", day: "today" }],
    ["Show me this week's results.", { kind: "results" }], ["Stop all agents.", { kind: "stop_agents" }], ["Yes, send it.", { kind: "approvals" }],
    ["Show Jonah Petrachus.", { kind: "customer", name: "Jonah Petrachus" }], ["How is the shop doing lately?", null],
    ["Tell Priya Calloway that your ring is ready to pick up", { kind: "draft_reply", name: "Priya Calloway", body: "Your ring is ready to pick up" }],
    ["Reply to Marin Ashby saying we open at 10 tomorrow", { kind: "draft_reply", name: "Marin Ashby", body: "We open at 10 tomorrow" }],
  ])("%s works as it was heard (CP-19)", (heard, intent) => {
    expect(intentOf(heard)).toEqual(intent);
    expect(intentOf(heard.replace(/[.,?]/gu, "").toLowerCase())).toEqual(intent && "name" in intent ? { ...intent, name: intent.name!.toLowerCase(), ...("body" in intent ? { body: expect.stringMatching(/^[A-Z]/) } : {}) } : intent);
  });
  it("keeps the fixed phrases before customer names, and names within 100 characters", () => {
    expect(intentOf("show results")).toEqual({ kind: "results" });
    expect(intentOf("customer Results")).toEqual({ kind: "customer", name: "Results" });
    expect(intentOf("Who is Uma Hart?")).toEqual({ kind: "customer", name: "Uma Hart" });
    expect(intentOf("show them", true)).toEqual({ kind: "customer", about: true });
    expect(intentOf(`find ${"n".repeat(101)}`)).toEqual({ kind: "customer", text: "That name is too long." });
  });
  it("has no intent that decides, sends or resumes (CP-5)", () => {
    for (const kind of COMPANION_INTENT_KINDS) expect(kind).not.toMatch(/approve|reject|send|publish|resume|connect|pay|delete|order/);
    for (const kind of ["approve", "send", "resume_agents", "order_reply"]) expect(companionIntentSchema.safeParse({ kind }).success).toBe(false);
    expect(NEVER_APPROVED_ACTIONS.has("inbox.reply.undo")).toBe(true);
  });
});

let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
beforeAll(async () => { w = await openFollowUpWorld("2026-10-19T08:00:00.000Z"); });
afterAll(async () => { await w?.close(); });
const at = (actorId: string, tenantId = w.a, on = true) => createSession({ ...w.deps(), companion: on }, { tenantId, actorId });
const zone = "UTC";
const turn = (say: string, o: { by?: string; key?: string; about?: string; t?: string } = {}) =>
  at(o.by ?? w.owner, o.t).companionTurn({ zone, say, ...(o.about ? { about: o.about } : {}) }, o.key ?? uid());
const tap = (intent: unknown, o: { by?: string; key?: string } = {}) => at(o.by ?? w.owner).companionTurn({ zone, intent }, o.key ?? uid());
const cardOf = <K extends CompanionCard["kind"]>(a: CompanionAnswer, kind: K) => {
  expect(a.cards.map((c) => c.kind), a.text).toEqual([kind]); return a.cards[0] as Extract<CompanionCard, { kind: K }>;
};
let n = 0;
const person = async (name: string | null, o: { email?: string | null; t?: string } = {}) => {
  const id = uid(), at_ = new Date(w.clk.now), email = o.email === undefined ? `p${n += 1}@haldenrowe.example` : o.email;
  await w.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    [o.t ?? w.a, id, name, email, email === null ? `+1212555${String(1000 + (n += 1))}` : null, at_]);
  return id;
};
const replies = (contactId: string) => w.cnt("inbox_replies", "tenant_id=$1 AND contact_id=$2", [w.a, contactId]);
const asks = (replyId: string, status = "pending") => w.cnt("approvals", "tenant_id=$1 AND target_id=$2 AND status=$3", [w.a, replyId, status]);
const sends = (replyId: string) => w.cnt("outbox", "tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [w.a, replyId]);
const everything = () => w.count("SELECT (SELECT count(*) FROM actions) + (SELECT count(*) FROM approvals) + (SELECT count(*) FROM inbox_replies) AS n");

describe("reads (CP-2, CP-4, CP-9, CP-10)", () => {
  it("is 404 while off, says so to a member, and refuses a body outside the contract", async () => {
    const off = at(w.owner, w.a, false);
    expect([await off.companionStatus(), await at(w.staff).companionStatus()]).toEqual([{ on: false }, { on: true }]);
    await expect(off.companionTurn({ zone, say: "help" }, uid())).rejects.toMatchObject({ code: "NotFound" });
    await expect(at(uid()).companionTurn({ zone, say: "help" }, uid())).rejects.toBeInstanceOf(Error);
    for (const body of [{ zone, say: " " }, { zone, say: "x".repeat(5201) }, { zone: "Mars", say: "help" }, { zone, say: "help", intent: { kind: "help" } },
      { zone, intent: { kind: "customer" } }, { zone, intent: { kind: "customer", name: "a", about: true } }, { zone, intent: { kind: "help", x: 1 } }])
      await expect(at(w.owner).companionTurn(body, uid()), JSON.stringify(body).slice(0, 80)).rejects.toMatchObject({ code: "ValidationFailed" });
  });
  it("answers every read with a card that parses, writes nothing, and a tap equals a phrase", async () => {
    const { contactId } = await w.inquiry("Rhea Sol"); const before = await everything();
    for (const [say, intent] of [["help", { kind: "help" }], ["briefing", { kind: "briefing" }], ["inbox", { kind: "inbox" }], ["approvals", { kind: "approvals" }],
      ["bookings this week", { kind: "bookings", day: "week" }], ["results", { kind: "results" }], ["agents", { kind: "agents" }],
      ["show Rhea Sol", { kind: "customer", contactId }]] as const) {
      const said = await turn(say);
      expect(await tap(intent), say).toEqual(said);
      expect([companionAnswerSchema.parse(said), said.intent]).toEqual([said, intent.kind]);
    }
    expect(await everything()).toBe(before);
    expect(cardOf(await turn("inbox"), "threads")).toMatchObject({ waiting: 1, threads: [{ contactId, needsReply: true }] });
    expect(cardOf(await turn("show rhea sol"), "customer")).toMatchObject({ contactId, name: "Rhea Sol", threadId: expect.stringContaining(contactId) });
    expect(await turn("make me a sandwich")).toMatchObject({ intent: null, text: expect.stringMatching(/^I didn't understand/), cards: [{ kind: "choice" }] });
  });
  it("understands the label of every choice under help when it is typed, for owner and staff", async () => {
    for (const actor of [w.owner, w.staff]) {
      const { choices } = cardOf(await at(actor).companionTurn({ zone, say: "help" }, uid()), "choice");
      expect(choices).toHaveLength(5);
      for (const { label, intent } of choices) expect(intentOf(label), label).toEqual(intent);
    }
  });
  it("shows the next 7 local days, in order, and the next booking of a customer", async () => {
    const c = await person("Bo King"), day = Date.parse("2026-10-19T00:00:00.000Z");
    const book = async (h: number) => {
      const made = await w.o().createBooking({ resourceId: w.resourceId, startsAt: new Date(day + h * HOUR).toISOString() }, uid());
      await w.o().linkBookingContact(made.result.id, { contactId: c, expectedRevision: 0 }, uid());
    };
    await book(24 * 6 + 10); await book(24 + 9); await book(12); await book(24 * 7 + 9);
    const starts = (a: CompanionAnswer) => cardOf(a, "bookings").bookings.map((b) => (Date.parse(b.startsAt) - day) / HOUR);
    expect([starts(await turn("bookings")), starts(await turn("bookings tomorrow")), starts(await turn("bookings this week"))]).toEqual([[12], [33], [12, 33, 154]]);
    expect((await turn("bookings")).text).toBe("1 booking today.");
    expect(cardOf(await turn("show Bo King"), "customer").nextBooking?.startsAt).toBe(new Date(day + 12 * HOUR).toISOString());
  });
  it("gives staff no results and says why, and finds nothing of another company", async () => {
    expect(await turn("results", { by: w.staff })).toEqual({ intent: "results", text: "Your role does not allow that. Ask an owner.", cards: [] });
    const foreign = await person("Foreign Person", { t: w.b });
    expect(await turn("show Foreign Person")).toMatchObject({ text: "No customer is called “Foreign Person”.", cards: [] });
    for (const intent of [{ kind: "customer", contactId: foreign }, { kind: "draft_reply", contactId: foreign, body: "hi" }])
      expect(await tap(intent)).toEqual({ intent: intent.kind, text: "That customer is not in your list.", cards: [] });
    expect((await turn("show them", { about: foreign })).cards).toEqual([]);
    expect(await w.cnt("inbox_replies", "contact_id=$1", [foreign])).toBe(0);
  });
});

describe("which customer (CP-7)", () => {
  it("matches whole words only, takes no wildcard and folds both sides", async () => {
    const [zed, mark, cmd] = [await person("Zed  O’Neil-Ray"), await person("100% Marked_Up Inc."), await person("Results")];
    for (const [say, id] of [["show zed o'neil-ray", zed], ["show ZED", zed], ["find Marked_Up", mark], ["find 100% marked_up inc", mark], ["customer results", cmd]] as const)
      expect(cardOf(await turn(say), "customer").contactId, say).toBe(id);
    for (const say of ["show Ze", "show O'Neil", "show %", "show _", "show Marked%Up", "show 100% Marked-Up"]) expect((await turn(say)).cards, say).toEqual([]);
  });
  it("offers two to five, and asks for more of the name after that", async () => {
    for (let i = 0; i < 5; i += 1) await person(`Quill ${i}`);
    const five = cardOf(await turn("tell Quill: Ready."), "choice");
    expect([five.body, five.choices.length, five.choices[0]!.intent]).toEqual(["Ready.", 5, { kind: "draft_reply", contactId: expect.any(String), body: "Ready." }]);
    await person("Quill 5");
    expect(await turn("show Quill")).toMatchObject({ text: expect.stringMatching(/^More than 5 customers/), cards: [] });
  });
});

describe("a reply draft (CP-6, CP-8)", () => {
  it("saves an owner's draft at once with one proposal, and sends nothing", async () => {
    const c = await person("Uma Hart"), key = uid(), a = await turn("tell Uma Hart: Your ring is ready.", { key }), d = cardOf(a, "draft");
    expect([a.text, d]).toEqual(["Saved a reply to Uma Hart. Nothing is sent until you approve it.",
      expect.objectContaining({ contactId: c, body: "Your ring is ready.", status: "draft", waiting: true, canUndo: true })]);
    expect(await turn("tell Uma Hart: Your ring is ready.", { key })).toEqual(a);
    expect([await replies(c), await asks(d.replyId), await sends(d.replyId)]).toEqual([1, 1, 0]);
    for (const say of ["approve", "approve all", "yes, send it"]) expect((await turn(say)).intent).toBe("approvals");
    expect([await asks(d.replyId), await asks(d.replyId, "approved")]).toEqual([1, 0]);
    // Another body, another customer and another kind of write under the key.
    await person("Vic Hart");
    for (const say of ["tell Uma Hart: Something else.", "tell Vic Hart: Your ring is ready.", "stop the agents"])
      await expect(turn(say, { key }), say).rejects.toMatchObject({ code: "IdempotencyConflict" });
  });
  it("saves nothing from a sentence of staff or a part of a name, and the tap saves", async () => {
    const c = await person("Ivo Stone");
    for (const [say, by] of [["tell Ivo Stone: Hello.", w.staff], ["tell Ivo: Hello.", w.owner]] as const) {
      const card = cardOf(await turn(say, { by }), "choice");
      expect([card.body, card.choices.length, await replies(c)]).toEqual(["Hello.", 1, 0]);
    }
    const { choices } = cardOf(await turn("tell Ivo Stone: Hello.", { by: w.staff }), "choice");
    const saved = await tap(choices[0]!.intent, { by: w.staff });
    expect([saved.text, cardOf(saved, "draft").canUndo, await replies(c)]).toEqual(["Saved a reply to Ivo Stone. Nothing is sent until an owner approves it.", true, 1]);
  });
  it("takes only a button that carries the customer as a confirmation", async () => {
    const c = await person("Nora Field"), before = await everything();
    for (const [by, name] of [[w.staff, "Nora Field"], [w.staff, "Nora"], [w.owner, "Nora"]] as const)
      cardOf(await tap({ kind: "draft_reply", name, body: "Ready." }, { by }), "choice");
    expect([await replies(c), await everything()]).toEqual([0, before]);
  });
  it("saves nothing for a customer without an email address", async () => {
    const c = await person("Nora Phone", { email: null });
    expect(await turn("tell Nora Phone: Hi")).toMatchObject({ text: expect.stringContaining("no email address"), cards: [] });
    expect(await replies(c)).toBe(0);
  });
  it("goes to the same customer on a retry, also when another has that name by then", async () => {
    const c = await person("Pia Lund"), key = uid(), first = await turn("tell Pia Lund: One.", { key }), other = await person("Pia Lund");
    expect(await turn("tell Pia Lund: One.", { key })).toEqual(first);
    expect([await replies(c), await replies(other)]).toEqual([1, 0]);
  });
  it("makes one draft and one proposal from two calls at once", async () => {
    const c = await person("Kit Moss"), key = uid();
    const both = await Promise.allSettled([turn("tell Kit Moss: Two.", { key }), turn("tell Kit Moss: Two.", { key })]);
    expect(both.every((r) => r.status === "fulfilled"), JSON.stringify(both.map((r) => r.status === "rejected" ? String(r.reason) : r.value.text))).toBe(true);
    const d = cardOf(await turn("tell Kit Moss: Two.", { key }), "draft");
    expect([await replies(c), await asks(d.replyId), d.waiting]).toEqual([1, 1, true]);
  });
  it("makes a lost proposal on the retry, but not one that was turned down", async () => {
    const c = await person("Lee Park"), key = uid(), d = cardOf(await turn("tell Lee Park: Three.", { key }), "draft");
    await w.exec("DELETE FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, d.replyId]);
    await w.exec("DELETE FROM outbox WHERE tenant_id=$1 AND action_id IN (SELECT id FROM actions WHERE tenant_id=$1 AND idempotency_key=$2)", [w.a, `companion:propose:${d.replyId}`]);
    await w.exec("DELETE FROM actions WHERE tenant_id=$1 AND action_type='approval.request' AND idempotency_key=$2", [w.a, `companion:propose:${d.replyId}`]);
    expect(cardOf(await turn("tell Lee Park: Three.", { key }), "draft").waiting).toBe(true);
    const { id } = await w.one<{ id: string }>("SELECT id FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, d.replyId]);
    await w.o().rejectApproval(id, {}, uid());
    const again = await turn("tell Lee Park: Three.", { key });
    expect([again.text, cardOf(again, "draft").waiting, await asks(d.replyId), await replies(c)])
      .toEqual(["Saved a reply to Lee Park, but it does not wait for approval yet. Open it to finish.", false, 0, 1]);
  });
});

describe("undo (CP-6, I-7)", () => {
  const drafted = async (name: string, by = w.owner) => {
    const contactId = await person(name), key = uid(), intent = { kind: "draft_reply", contactId, body: "Ready." };
    return { key, intent, contactId, replyId: cardOf(await tap(intent, { by, key }), "draft").replyId };
  };
  const undo = (replyId: string, by = w.owner, key = uid()) => tap({ kind: "undo_draft", replyId }, { by, key });
  const status = async (id: string) => (await w.one<{ status: string }>("SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [w.a, id])).status;
  it("discards the draft and takes its proposal back, once", async () => {
    const { replyId, key, intent } = await drafted("Undo One"), k = uid(), a = await undo(replyId, w.owner, k);
    expect([a.text, cardOf(a, "draft")]).toEqual(["The reply to Undo One was discarded. Nothing was sent.", expect.objectContaining({ status: "discarded", waiting: false, canUndo: false })]);
    expect([await asks(replyId), await asks(replyId, "revoked")]).toEqual([0, 1]);
    expect(await undo(replyId, w.owner, k)).toEqual(a);
    expect(await undo(replyId)).toMatchObject({ text: "That reply is no longer a draft, so there is nothing to undo.", cards: [] });
    // A retry of the draft tells what is true now and proposes nothing again.
    expect(await tap(intent, { key })).toEqual({ ...a, intent: "draft_reply" });
    expect(await asks(replyId)).toBe(0);
  });
  it("is for the member who drafted it, and never for another company", async () => {
    const mine = await drafted("Undo Two", w.staff);
    expect(await undo(mine.replyId, w.owner)).toMatchObject({ text: "Another member wrote that reply, so you can't undo it.", cards: [] });
    expect(await at(w.ownerB, w.b).companionTurn({ zone, intent: { kind: "undo_draft", replyId: mine.replyId } }, uid()))
      .toMatchObject({ text: "That reply is not here any more.", cards: [] });
    expect([await status(mine.replyId), await asks(mine.replyId)]).toEqual(["draft", 1]);
    expect((await undo(mine.replyId, w.staff)).text).toContain("was discarded");
  });
  it("looks at every open proposal, not only the newest", async () => {
    const ask = (replyId: string, by: string) => at(by).requestApproval({ action: { actionType: "inbox.reply.send", target: { type: "inbox_reply", id: replyId }, payload: { replyId } }, summary: "Send it" }, uid());
    const older = (replyId: string) => w.exec("UPDATE approvals SET requested_at=requested_at - interval '1 minute' WHERE tenant_id=$1 AND target_id=$2", [w.a, replyId]);
    const one = await drafted("Undo Many"); await older(one.replyId); await ask(one.replyId, w.owner);
    expect(await asks(one.replyId)).toBe(2);
    expect((await undo(one.replyId)).text).toContain("was discarded");
    expect([await asks(one.replyId), await asks(one.replyId, "revoked")]).toEqual([0, 2]);
    // Somebody else's older one: staff may not take it back, and the card offers no Undo.
    const two = await drafted("Undo Others", w.staff);
    await w.exec("UPDATE approvals SET requested_by=$3 WHERE tenant_id=$1 AND target_id=$2", [w.a, two.replyId, w.owner]);
    await older(two.replyId); await ask(two.replyId, w.staff);
    expect(cardOf(await tap(two.intent, { by: w.staff, key: two.key }), "draft")).toMatchObject({ waiting: true, canUndo: false });
    expect(await undo(two.replyId, w.staff)).toMatchObject({ text: expect.stringContaining("Another member asked"), cards: [] });
    // An older approved one.
    const three = await drafted("Undo Approved");
    await w.exec("UPDATE approvals SET status='approved', decided_by=$3, decided_at=requested_at WHERE tenant_id=$1 AND target_id=$2", [w.a, three.replyId, w.owner]);
    await older(three.replyId); await ask(three.replyId, w.owner);
    expect(cardOf(await tap(three.intent, { key: three.key }), "draft")).toMatchObject({ waiting: false, canUndo: false });
    expect(await undo(three.replyId)).toMatchObject({ text: expect.stringContaining("already approved"), cards: [] });
    expect(await status(three.replyId)).toBe("draft");
  });
  it("leaves no way to a conversation that does not exist", async () => {
    const { replyId } = await drafted("Undo Thread");
    expect(cardOf(await undo(replyId), "draft").threadId).toBeNull();
  });
  it("refuses its key for a draft, also when the name would only lead to a question", async () => {
    const { replyId } = await drafted("Undo Key"), key = uid();
    await undo(replyId, w.owner, key);
    await expect(turn("tell Undo: Ready.", { key })).rejects.toMatchObject({ code: "IdempotencyConflict" });
  });
  it("refuses after an approval", async () => {
    const { replyId } = await drafted("Undo Three");
    await w.o().approveReply(replyId, {}, uid());
    expect((await undo(replyId)).cards).toEqual([]);
    expect(await status(replyId)).toBe("approved");
  });
  it("never says undone beside an approval that wins", async () => {
    for (let i = 0; i < 6; i += 1) {
      const { replyId } = await drafted(`Undo Race ${i}`);
      // Both wait for the same proposal, so the order is the database's.
      const hold = await holdLock(w.service, "SELECT 1 FROM approvals WHERE tenant_id=$1 AND target_id=$2 FOR UPDATE", [w.a, replyId]);
      const jobs = i % 2 ? [() => w.o().approveReply(replyId, {}, uid()), () => undo(replyId)] : [() => undo(replyId), () => w.o().approveReply(replyId, {}, uid())];
      const first = jobs[0]!().then((v) => v, (e: unknown) => e);
      await waitForLock(w.database.pool, hold.pid);
      const second = jobs[1]!().then((v) => v, (e: unknown) => e);
      hold.release(); await hold.done;
      const done = await Promise.all([first, second]), said = done[i % 2 ? 1 : 0] as CompanionAnswer, now = await status(replyId);
      expect(["approved", "discarded"], String(done[0]) + String(done[1])).toContain(now);
      expect(said.text.includes("was discarded"), said.text).toBe(now === "discarded");
      expect(await sends(replyId) > 0).toBe(now === "approved");
    }
  });
});

describe("stopping the agents (CP-6)", () => {
  it("stops at once for staff, repeats safely, and a retry after a resume claims no stop", async () => {
    const key = uid(), a = await turn("stop the agents", { by: w.staff, key }), card = cardOf(a, "agents");
    expect([a.text, card.stopped, card.canStop, card.canResume]).toEqual([expect.stringMatching(/^Your agents are stopped\./), true, false, false]);
    expect(await turn("stop the agents", { by: w.staff, key })).toEqual(a);
    expect(cardOf(await turn("stop"), "agents")).toMatchObject({ stopped: true, canResume: true });
    expect(await w.cnt("actions", "tenant_id=$1 AND action_type='agent.tenant.stop'", [w.a])).toBe(1);
    await w.o().resumeAgents({ expectedRevision: card.revision }, uid());
    expect((await turn("stop the agents", { by: w.staff, key })).text).toMatch(/^Your agents are running\./);
  });
});
