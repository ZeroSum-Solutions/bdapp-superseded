// companion.md CP-13..CP-17: what a model may read, what its answer may do, and everything that keeps it out.
import { randomUUID as uid } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  COMPANION_AGREE_ACTION, COMPANION_REPORT_ACTION, COMPANION_REVOKE_ACTION, COMPANION_TARGET, COMPANION_WORDING_VERSION,
  TenantDenied, companionDisclosure, type CompanionAnswer,
} from "@zs/contracts";
import { FAKE_MODEL_PRICES, createFakeCompanionModel, createFakeTextModel, createSession, setGlobalAgentSwitch, type CompanionModelConfig, type TextModelRequest } from "../src/index.js";
import { cannotBeApproved } from "../src/approvals/policy.js";
import { companionModelRequest, ownWords, readModelAnswer, type CompanionQuestion } from "../src/companion/model.js";
import { DAY, expectErr, openFollowUpWorld } from "./edge-helpers.js";

const q = (sentence: string, customerOnScreen = false): CompanionQuestion => ({ sentence, today: "2026-10-19", customerOnScreen });
const flat = (kind: string, o: object = {}) => ({ kind, day: null, name: null, about: null, body: null, ...o });
describe("a model's answer (CP-14)", () => {
  it("keeps only words that stand in the sentence, in the member's own spelling", () => {
    expect(ownWords("Let UMA hart know", " Uma Hart ")).toBe("UMA hart");
    expect(ownWords("write to José Ñandú now", "josé ñandú")).toBe("José Ñandú");
    expect(ownWords("say (hi)!", "(hi)!")).toBe("(hi)!");
    expect(ownWords("it costs $5.00", "$5.00")).toBe("$5.00");
    for (const part of ["Uma", "man", "Uman x", "", "  ", "U.*"]) expect(ownWords("find Umansky", part), part).toBeNull();
    expect(ownWords("cafe\u0301 list", "cafe")).toBeNull(); // The accent belongs to the word.
    for (const [s, part] of [["I can't come", "I can"], ["I can’t come", "can"], ["I can’t come", "’"], ["I can't come", "t come"], ["well... no", "..."]] as const) expect(ownWords(s, part), part).toBeNull();
    expect([ownWords("is Uma's order in", "uma"), ownWords("I can't come", "I can't come"), ownWords("tell her 'yes'", "yes"), ownWords("tell her 👍", "👍")]).toEqual(["Uma", "I can't come", "yes", "👍"]);
  });
  it("turns the flat answer into one intent of the closed list, or into nothing", () => {
    const read = (answer: unknown, s = "let Uma know it is ready", on = false) => readModelAnswer(answer, q(s, on));
    expect(read(flat("none"))).toEqual({ intent: null });
    expect(read(flat("inbox", { day: "today", name: "Nobody", body: "x" }))).toEqual({ intent: { kind: "inbox" } });
    expect(read(flat("bookings", { day: "week" }))).toEqual({ intent: { kind: "bookings", day: "week" } });
    expect(read(flat("draft_reply", { name: "uma", body: "it is ready" }))).toEqual({ intent: { kind: "draft_reply", name: "Uma", body: "it is ready" } });
    expect(read(flat("customer", { about: true }), "who is this", true)).toEqual({ intent: { kind: "customer", about: true } });
    expect(read(flat("customer", { about: false, name: "Uma" }))).toEqual({ intent: { kind: "customer", name: "Uma" } });
    for (const [what, bad] of Object.entries({
      "no day": flat("bookings"), "another day": flat("bookings", { day: "friday" }), "a name of its own": flat("customer", { name: "Vic" }),
      "part of a word": flat("customer", { name: "Um" }), "no customer": flat("customer"), "a corrected body": flat("draft_reply", { name: "Uma", body: "It's ready" }),
      "no body": flat("draft_reply", { name: "Uma" }), "nobody on the screen": flat("customer", { about: true }), "both": flat("customer", { about: true, name: "Uma" }),
      "a customer ID": flat("customer", { name: "Uma", contactId: uid() }), "a kind that decides": flat("approve"), "undo": flat("undo_draft"), "a missing field": { kind: "inbox" }, "text": "inbox", "nothing": null,
    })) expect(read(bad, undefined, what === "both"), what).toBeNull();
  });
  it("asks with the sentence, the date and one yes or no, and nothing else", () => {
    const r = companionModelRequest(q("hello"));
    expect(r.input).toEqual({ sentence: "hello", today: "2026-10-19", customerOnScreen: false });
    expect([r.maxOutputTokens, r.system.includes("hello")]).toEqual([300, false]);
  });
  it("knows a wording for each provider, and none for another version", () => {
    for (const p of ["cerebras", "fake"]) expect(companionDisclosure(p, COMPANION_WORDING_VERSION)?.body.length).toBeGreaterThan(0);
    expect([companionDisclosure("other", COMPANION_WORDING_VERSION), companionDisclosure("toString", COMPANION_WORDING_VERSION), companionDisclosure("cerebras", COMPANION_WORDING_VERSION + 1)]).toEqual([null, null, null]);
  });
});

let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
let asked: TextModelRequest[] = [], reply: (r: CompanionQuestion) => unknown = () => flat("none"), errors: unknown[] = [];
beforeAll(async () => { w = await openFollowUpWorld("2026-10-19T08:00:00.000Z"); });
afterAll(async () => { await w?.close(); });
const config = (o: Partial<CompanionModelConfig> = {}): CompanionModelConfig => ({
  provider: "fake", prices: FAKE_MODEL_PRICES, report: (e) => { errors.push(e.error); },
  model: createFakeTextModel("personal_data", (r) => { asked.push(r); return reply(r.input as CompanionQuestion); }), ...o });
const at = (actorId: string, o: Partial<CompanionModelConfig> | null = {}, tenantId = w.a) =>
  createSession({ ...w.deps(), companion: true, ...(o === null ? {} : { companionModel: config(o) }) }, { tenantId, actorId });
const terms = { provider: "fake", wordingVersion: COMPANION_WORDING_VERSION };
const turn = (say: string, o: { by?: string; key?: string; about?: string; zone?: string; with?: Partial<CompanionModelConfig> | null } = {}) =>
  at(o.by ?? w.owner, o.with).companionTurn({ zone: o.zone ?? "UTC", say, ...(o.about ? { about: o.about } : {}) }, o.key ?? uid());
const calls = (outcome = "%") => w.cnt("agent_model_calls", "tenant_id=$1 AND agent_kind='companion' AND outcome LIKE $2 AND created_at>$3", [w.a, outcome, new Date(w.clk.now - DAY / 2)]);
const status = async (by = w.owner) => (await at(by).companionStatus()).model;
const unknown = (a: CompanionAnswer) => { expect([a.intent, a.text.startsWith("I didn't understand that.")]).toEqual([null, true]); };
const person = async (name: string) => {
  const id = uid(), now = new Date(w.clk.now);
  await w.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)", [w.a, id, name, `${id}@haldenrowe.example`, now]);
  return id;
};
/** As the runtime role, which is the only one that may write an agreement. */
const member = (sql: string, p: unknown[]) => w.database.db.tenant(w.a, (tx) => tx.query(sql, p));
beforeEach(async () => {
  await member("DELETE FROM companion_agreements WHERE tenant_id=$1", [w.a]);
  w.clk.add(DAY); // The calls cannot be deleted: each test gets a day of its own.
  await w.exec("DELETE FROM agent_settings WHERE tenant_id=$1 AND agent_kind='companion'", [w.a]);
  asked = []; errors = []; reply = () => flat("none");
});
const agree = (by = w.owner) => at(by).agreeCompanion(terms, uid());

describe("agreeing (CP-16)", () => {
  it("is each member's own; only the owner's turns the kind on, and taking it back leaves it on", async () => {
    expect((await at(w.owner, null).companionStatus())).toEqual({ on: true });
    expect(await status()).toEqual({ ...terms, agreed: false, state: "off" });
    await expectErr(agree(w.staff), "Conflict", "disabled");
    const key = uid(), first = await at(w.owner).agreeCompanion(terms, key);
    expect([first.result, (await at(w.owner).agreeCompanion(terms, key)).result]).toEqual([{ agreed: true }, { agreed: true }]);
    expect([await status(), (await status(w.staff))?.agreed]).toEqual([{ ...terms, agreed: true, state: "on" }, false]);
    reply = () => flat("inbox");
    unknown(await turn("anyone been in touch", { by: w.staff })); expect(asked).toEqual([]);
    await agree(w.staff); expect((await turn("anyone been in touch", { by: w.staff })).intent).toBe("inbox");
    // With the switch off the way back still works, and the way in is closed.
    expect((await at(w.owner, null).revokeCompanion(uid())).result).toEqual({ agreed: false });
    await expect(at(w.owner, null).agreeCompanion(terms, uid())).rejects.toMatchObject({ code: "NotFound" });
    expect([await status(), (await status(w.staff))?.agreed]).toEqual([{ ...terms, agreed: false, state: "on" }, true]);
    unknown(await turn("anyone been in touch")); expect(asked).toHaveLength(1);
  });
  it("counts for one provider and one wording", async () => {
    await expectErr(at(w.owner).agreeCompanion({ ...terms, provider: "cerebras" }, uid()), "Conflict", "disclosure_changed");
    await expectErr(at(w.owner).agreeCompanion({ ...terms, wordingVersion: terms.wordingVersion + 1 }, uid()), "Conflict", "disclosure_changed");
    await agree();
    unknown(await turn("anyone been in touch", { with: { provider: "cerebras" } }));
    await member("UPDATE companion_agreements SET wording_version=99 WHERE tenant_id=$1", [w.a]);
    unknown(await turn("anyone been in touch")); expect([asked, (await status())?.agreed]).toEqual([[], false]);
  });
  it("cannot be done through the settings, which can still turn it off", async () => {
    const o = at(w.owner), s = await o.getAgentKindStatus("companion"), put = (enabled: boolean, expectedRevision: number) =>
      o.updateAgentKindSettings("companion", { ...s.settings, enabled, expectedRevision }, uid());
    await expectErr(put(true, s.revision), "Conflict", "kind_not_available");
    await agree(); await put(false, (await o.getAgentKindStatus("companion")).revision);
    expect((await status())?.state).toBe("off");
    await expectErr(put(true, (await o.getAgentKindStatus("companion")).revision), "Conflict", "kind_not_available");
  });
  it("is refused while the kind is stopped, also to the owner", async () => {
    await agree(); await at(w.owner).killAgentKind("companion", {}, uid());
    expect((await status())?.state).toBe("stopped");
    await expectErr(agree(), "Conflict", "tenant_killed"); await expectErr(agree(w.staff), "Conflict", "tenant_killed");
    unknown(await turn("anyone been in touch")); expect(asked).toEqual([]);
    await at(w.owner).resumeAgentKind("companion", {}, uid());
    expect((await status())?.state).toBe("on");
  });
  it("is out of another company's reach, goes with the member, and is never asked for as an approval", async () => {
    const m = await w.addMember(w.a, "staff"); await agree(); await agree(m.userId);
    expect((await w.runB("SELECT 1 FROM companion_agreements WHERE tenant_id=$1", [w.a])).rowCount).toBe(0);
    expect((await w.runB("DELETE FROM companion_agreements WHERE tenant_id=$1", [w.a])).rowCount).toBe(0);
    await expect(w.runB("INSERT INTO companion_agreements (tenant_id,member_id,provider,wording_version,agreed_at) VALUES ($1,$2,'fake',1,now())",
      [w.a, m.memberId])).rejects.toMatchObject({ code: "42501" });
    await w.o().removeMember(m.memberId, uid());
    expect(await w.cnt("companion_agreements", "tenant_id=$1", [w.a])).toBe(1);
    await expect(agree(m.userId)).rejects.toBeInstanceOf(TenantDenied);
    for (const a of [COMPANION_AGREE_ACTION, COMPANION_REVOKE_ACTION, COMPANION_REPORT_ACTION]) expect(cannotBeApproved(a)).toBe(true);
    const action = { actionType: COMPANION_AGREE_ACTION, target: { type: COMPANION_TARGET, id: w.a }, payload: terms };
    await expectErr(w.st().requestApproval({ action, summary: "Agree" }, uid()), "ValidationFailed");
  });
});

describe("a turn with a model (CP-13, CP-15, CP-17)", () => {
  beforeEach(() => agree());
  it("asks only for what no phrase understood, and sends three facts", async () => {
    const id = await person("Uma Hart"), day = (back: number) => new Date(w.clk.now - back * DAY).toISOString().slice(0, 10);
    for (const say of ["help", "show results", "tell Uma:  ", `tell Uma: ${"x".repeat(5001)}`]) expect((await turn(say)).reportId, say).toBeUndefined();
    expect(asked).toEqual([]);
    unknown(await turn("anything odd going on", { about: id, zone: "Pacific/Auckland" })); // 08:00 UTC is 21:00 there.
    unknown(await turn("anything odd going on", { zone: "Pacific/Pago_Pago" }));
    expect(asked.map((r) => r.input)).toEqual([
      { sentence: "anything odd going on", today: day(0), customerOnScreen: true }, { sentence: "anything odd going on", today: day(1), customerOnScreen: false }]);
    expect(JSON.stringify(asked)).not.toMatch(new RegExp(`${id}|Uma|haldenrowe|${w.owner}`));
  });
  it("runs a read at once and names the request in the answer, also when nothing fits", async () => {
    reply = () => flat("inbox");
    const a = await turn("anyone been in touch"); expect(a.intent).toBe("inbox");
    expect(await w.one("SELECT outcome, run_id, agent_kind, lane FROM agent_model_calls WHERE tenant_id=$1 AND subject_id=$2", [w.a, a.reportId]))
      .toEqual({ outcome: "ok", run_id: null, agent_kind: "companion", lane: "personal_data" });
    reply = () => flat("none");
    const none = await turn("sing a song"); unknown(none); expect(none.reportId).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("only offers a stop and a draft, and the button does it (CP-15)", async () => {
    const id = await person("Vic Lane"), before = await w.cnt("actions", "tenant_id=$1", [w.a]);
    reply = () => flat("stop_agents");
    const stop = await turn("make them all quit");
    expect(stop.cards).toMatchObject([{ kind: "choice", choices: [{ intent: { kind: "stop_agents" } }] }]);
    reply = () => flat("draft_reply", { name: "vic lane", body: "it is ready" });
    const draft = await turn("Let Vic Lane know it is ready");
    expect(draft.cards).toMatchObject([{ kind: "choice", choices: [{ intent: { kind: "draft_reply", contactId: id, body: "it is ready" } }] }]);
    expect([await w.cnt("actions", "tenant_id=$1", [w.a]), await w.cnt("inbox_replies", "tenant_id=$1 AND contact_id=$2", [w.a, id])]).toEqual([before, 0]);
    const choice = draft.cards[0]!; if (choice.kind !== "choice") throw new Error("no choice");
    const saved = await at(w.owner).companionTurn({ zone: "UTC", intent: choice.choices[0]!.intent }, uid());
    expect([saved.cards[0]?.kind, saved.reportId, asked.length]).toEqual(["draft", undefined, 2]);
  });
  it("asks once per key, whatever came of it, and says what it says without a model", async () => {
    const fail = () => { throw new Error("vendor down"); };
    for (const [answer, outcome] of [[() => flat("inbox"), "ok"], [() => flat("customer", { name: "Someone Else" }), "invalid"], [fail, "error"]] as const) {
      asked = []; reply = answer; const key = uid(), first = await turn("anyone been in touch", { key });
      if (outcome === "ok") expect(first.intent).toBe("inbox"); else { unknown(first); expect(first.reportId).toBeUndefined(); }
      expect(await calls(outcome)).toBe(1);
      unknown(await turn("anyone been in touch", { key })); expect([asked.length, await calls(outcome)], outcome).toEqual([1, 1]);
    }
  });
  it("gives up after its time", async () => {
    const model = { ...createFakeCompanionModel(), complete: () => new Promise<never>(() => undefined) };
    unknown(await turn("anyone been in touch", { with: { model, timeoutMs: 30 } }));
    expect(await calls("error")).toBe(1);
  });
  it.each([
    ["the kind is stopped", () => at(w.owner).killAgentKind("companion", {}, uid())],
    ["the member takes it back", () => at(w.owner).revokeCompanion(uid())],
  ])("throws the answer away when %s meanwhile", async (_what, during) => {
    const base = createFakeTextModel("personal_data", () => flat("inbox"));
    unknown(await turn("anyone been in touch", { with: { model: { ...base, complete: async (r, s) => { await during(); return base.complete(r, s); } } } }));
    expect(await calls("ok")).toBe(1);
  });
  it("waits for an agreement that is being taken back, and then sends nothing", async () => {
    reply = () => flat("inbox"); let going: Promise<CompanionAnswer> | undefined;
    await member("SELECT 1", []);
    await w.database.db.tenant(w.a, async (tx) => {
      await tx.query("DELETE FROM companion_agreements WHERE tenant_id=$1", [w.a]);
      going = turn("anyone been in touch");
      await new Promise((r) => setTimeout(r, 300));
    });
    unknown(await going!); expect([asked, await calls()]).toEqual([[], 0]);
  });
  it("stores what a call cost also when nobody waits for the answer any more", async () => {
    const gone = new AbortController(), { db } = w.database, base = createFakeTextModel("personal_data", () => flat("inbox"));
    const model = { ...base, complete: async (r: TextModelRequest, s: AbortSignal) => { gone.abort(); return base.complete(r, s); } };
    const bound = { ...db, tenant: <T,>(id: string, work: Parameters<typeof db.tenant<T>>[1], o?: Parameters<typeof db.tenant>[2]) => db.tenant<T>(id, work, { signal: gone.signal, ...o }) };
    const s = createSession({ ...w.deps(), db: bound, settleDb: db, companion: true, companionModel: config({ model }) }, { tenantId: w.a, actorId: w.owner });
    await expect(s.companionTurn({ zone: "UTC", say: "anyone been in touch" }, uid())).rejects.toMatchObject({ reason: "aborted" });
    expect(await calls("ok")).toBe(1);
  });
  it("has no quiet hours", async () => {
    await w.exec("UPDATE agent_settings SET quiet_start_minute=0, quiet_end_minute=1439 WHERE tenant_id=$1 AND agent_kind='companion'", [w.a]);
    expect(await at(w.owner).getAgentKindStatus("companion")).toMatchObject({ canRun: true, blockedBy: null });
  });
  it("is stopped by the company's stop, and by the switch over all companies", async () => {
    await at(w.owner).companionTurn({ zone: "UTC", intent: { kind: "stop_agents" } }, uid());
    expect((await status())?.state).toBe("stopped"); unknown(await turn("anyone been in touch"));
    await expectErr(agree(), "Conflict", "tenant_killed");
    await at(w.owner).resumeAgents({ expectedRevision: (await w.o().getAgentStop()).revision }, uid()); expect((await status())?.state).toBe("on");
    const all = (killed: boolean) => w.service((tx) => setGlobalAgentSwitch(tx, { killed, now: new Date(w.clk.now) }));
    await all(true);
    try { expect((await status())?.state).toBe("stopped"); unknown(await turn("anyone been in touch")); } finally { await all(false); }
    expect([asked, errors]).toEqual([[], []]);
  });
  it("stays inside its cap, and leaves the warning at 80%", async () => {
    const cap = (n: number) => w.exec("UPDATE agent_settings SET max_cost_micros_per_day=$2 WHERE tenant_id=$1 AND agent_kind='companion'", [w.a, n]);
    const warnings = () => w.cnt("actions", "tenant_id=$1 AND action_type='agent.cost.warn'", [w.a]), before = await warnings();
    await cap(1); unknown(await turn("anyone been in touch")); expect([asked.length, await warnings()]).toEqual([0, before]);
    await cap(1_000_000); await turn("anyone been in touch"); expect(await warnings()).toBe(before);
    const spent = Number((await w.one<{ s: string }>("SELECT sum(cost_micros) AS s FROM agent_model_calls WHERE tenant_id=$1 AND agent_kind='companion' AND created_at>$2", [w.a, new Date(w.clk.now - DAY / 2)])).s);
    await w.exec("INSERT INTO agent_model_calls (tenant_id,id,call_key,agent_kind,lane,model,cost_micros,outcome,created_at) VALUES ($1,$2,$3,'companion','personal_data','fake-follow-up',$4,'ok',$5)",
      [w.a, uid(), uid(), 850_000 - spent, w.clk.clock.now()]);
    let early = -1; const base = createFakeTextModel("personal_data", () => flat("inbox"));
    await turn("anyone been in touch", { with: { model: { ...base, complete: async (r, s) => { early = await warnings(); return base.complete(r, s); } } } });
    expect(early).toBe(before); // The call goes first: nothing fits between it and its reservation.
    await turn("anyone been in touch");
    expect([await warnings(), errors]).toEqual([before + 1, []]); // Once a day.
  });
});

describe("Report this answer (CP-16)", () => {
  it("takes a closed reason for a request of this company, and no words", async () => {
    await agree(); reply = () => flat("inbox");
    const { reportId } = await turn("anyone been in touch"), report = (body: object, s = at(w.owner)) => s.reportCompanion(body, uid());
    expect((await report({ reportId, reason: "wrong_meaning" })).result).toEqual({ reported: true });
    expect((await report({ reportId, reason: "other" }, at(w.staff, null))).result).toEqual({ reported: true });
    for (const bad of [{ reportId, reason: "rude" }, { reportId, reason: "other", note: "Uma" }, { reason: "other" }]) await expectErr(report(bad), "ValidationFailed");
    await expect(report({ reportId: uid(), reason: "other" })).rejects.toBeInstanceOf(TenantDenied);
    await w.exec(`INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)
      VALUES ($1,'studio','month','canceled',$2,$2,$2)`, [w.a, new Date(w.clk.now)]);
    await expectErr(agree(), "Conflict", "plan_read_only"); unknown(await turn("anyone been in touch"));
    expect((await report({ reportId, reason: "harmful" })).result).toEqual({ reported: true });
    expect((await at(w.owner).revokeCompanion(uid())).result).toEqual({ agreed: false });
  });
});
