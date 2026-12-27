import { ApiError } from "@zs/client";
import { describe, expect, it, vi } from "vitest";
import { createApi, type Answer, type TurnRequest } from "../src/lib/api";
import { createCompanion, createNotice, modelOffer, namesIn, undoUntil, UNDO_MS } from "../src/lib/companion";
import { COMPANION_WORDING_VERSION } from "@zs/contracts";
import type { Fetch } from "../src/lib/request";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const customer = { kind: "customer" as const, contactId: id(5), name: "Uma", email: "uma@example.com", phone: null, nextBooking: null, threadId: null };
const draft = { kind: "draft" as const, replyId: id(3), contactId: id(5), name: "Uma", threadId: "c", subject: "Hello", body: "Ready.", status: "draft" as const, waiting: true, canUndo: true };
const choice = { kind: "choice" as const, body: null, choices: [{ label: "Show my briefing", intent: { kind: "briefing" as const } }] };
const answer = (over: Partial<Answer> = {}): Answer => ({ intent: "customer", text: "This is Uma.", cards: [customer], ...over });

describe("CP-9: reading an answer", () => {
  const read = async (body: unknown) => {
    const fetch = vi.fn<Fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
    const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
    return { fetch, answer: await api.companionTurn({ zone: "UTC", say: "show Uma" }, { idempotencyKey: "key" }) };
  };
  it("posts the sentence with its key", async () => {
    const { fetch, answer: got } = await read(answer());
    const [url, init] = fetch.mock.calls[0]!;
    expect([url, init.method, JSON.parse(String(init.body))]).toEqual(["https://api.test/v1/companion/turns", "POST", { zone: "UTC", say: "show Uma" }]);
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("key");
    expect(got).toEqual(answer());
  });
  it("leaves out a card it does not know and keeps the rest, also for a new intent", async () => {
    const got = await read({ intent: "invoice", text: "Here.", cards: [{ kind: "invoice", total: 5 }, { ...customer, tags: ["vip"] }, { kind: "customer" }] });
    expect(got.answer).toEqual({ intent: "invoice", text: "Here.", cards: [customer] });
  });
  it("never offers a button whose intent it would send only in part", async () => {
    const newer = { ...choice, choices: [{ label: "Briefing", intent: { kind: "briefing", since: "monday" } }] };
    expect((await read(answer({ cards: [newer, choice] as never }))).answer.cards).toEqual([choice]);
  });
});

function companion(...answers: (Answer | Error)[]) {
  let n = 0, now = 1_000;
  const calls: { body: TurnRequest; key: string }[] = [], onWrote = vi.fn();
  const companionTurn = async (body: TurnRequest, o: { idempotencyKey: string }) => {
    calls.push({ body, key: o.idempotencyKey });
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, onWrote, tick: (ms: number) => { now += ms; }, c: createCompanion({ api: { companionTurn }, newId: () => `key-${++n}`, now: () => now, onWrote }) };
}

describe("CP-11: the companion on Home", () => {
  it("keeps the text until the server answered, and asks again with the same key, also when the zone became known", async () => {
    const t = companion(new ApiError("network", "offline"), answer(), answer());
    t.c.type("  tell Uma: ready ");
    await t.c.send("UTC");
    expect([t.c.state().text, t.c.state().failed]).toEqual(["  tell Uma: ready ", { say: "tell Uma: ready" }]);
    await t.c.again("America/New_York");
    expect([t.c.state().text, t.c.state().failed, t.c.state().answer?.text]).toEqual(["", null, "This is Uma."]);
    t.c.type("tell Uma: ready"); t.c.back();
    await t.c.send("UTC");
    expect(t.calls.map((x) => x.key)).toEqual(["key-1", "key-1", "key-2"]);
  });
  it("pressing Send again after a lost answer is the same request too", async () => {
    const t = companion(answer(), new ApiError("server", "down", 503), answer());
    t.c.type("show Uma"); await t.c.send("UTC");
    t.c.type("tell her: ready"); await t.c.send("UTC"); await t.c.send("UTC");
    expect(t.calls.slice(1)).toEqual([1, 2].map(() => ({ body: { zone: "UTC", say: "tell her: ready", about: id(5) }, key: "key-2" })));
  });
  it("runs one turn at a time and keeps what was typed meanwhile", async () => {
    const t = companion(answer(), answer());
    t.c.type("show Uma");
    const first = t.c.send("UTC");
    t.c.type("show Ben");
    await Promise.all([t.c.send("UTC"), t.c.tap({ kind: "stop_agents" }, "UTC"), first]);
    expect([t.calls.length, t.c.state().text, t.c.state().busy]).toEqual([1, "show Ben", false]);
  });
  it("sends nothing for an empty box", async () => {
    const t = companion();
    t.c.type("  "); await t.c.send("UTC");
    expect(t.calls).toEqual([]);
  });
  it("a tap leaves the box alone, and Back takes the customer off the screen", async () => {
    const t = companion(answer(), answer());
    t.c.type("tell her: hi"); await t.c.tap({ kind: "customer", contactId: id(5) }, "UTC");
    expect(t.c.state().text).toBe("tell her: hi");
    t.c.back(); await t.c.send("UTC");
    expect(t.calls[1]!.body).toEqual({ zone: "UTC", say: "tell her: hi" });
  });
  it("reads everything again after a write or a lost answer, not after a read", async () => {
    const t = companion(answer(), answer({ intent: "draft_reply", cards: [draft] }), new ApiError("network", "offline"));
    await t.c.tap({ kind: "briefing" }, "UTC"); expect(t.onWrote).toHaveBeenCalledTimes(0);
    await t.c.tap({ kind: "briefing" }, "UTC"); expect(t.onWrote).toHaveBeenCalledTimes(1);
    await t.c.tap({ kind: "briefing" }, "UTC"); expect(t.onWrote).toHaveBeenCalledTimes(2);
  });
  it("offers Undo for a minute after the draft only, and drops the answer once the member acted on that reply", async () => {
    const t = companion(answer({ intent: "draft_reply", cards: [draft] }), answer({ intent: "undo_draft", cards: [draft] }), answer({ cards: [draft] }));
    t.tick(500); await t.c.tap({ kind: "briefing" }, "UTC");
    expect(undoUntil(t.c.state())).toBe(1_500 + UNDO_MS);
    await t.c.tap({ kind: "undo_draft", replyId: id(3) }, "UTC");
    expect(undoUntil(t.c.state())).toBe(0);
    t.c.acted(id(9)); expect(t.c.state().answer).not.toBeNull();
    t.c.acted(id(3)); expect(t.c.state().answer).toBeNull();
  });
});

describe("CP-11: decisions beside a turn", () => {
  it("drops a late answer about a reply that was decided while it ran", async () => {
    const t = companion(answer({ intent: "draft_reply", cards: [draft] }), answer({ intent: "draft_reply", cards: [draft] }));
    const late = t.c.tap({ kind: "briefing" }, "UTC");
    t.c.acted(id(3)); await late;
    expect([t.c.state().answer, t.c.state().busy]).toEqual([null, false]);
    await t.c.tap({ kind: "briefing" }, "UTC"); // A later answer is newer than that decision.
    expect(t.c.state().answer).not.toBeNull();
  });
  it("starts no turn during another write, and shows how things stand after it", async () => {
    const t = companion(answer({ intent: "agents" }), answer()); let finish = () => {};
    const work = t.c.after(() => new Promise<void>((done) => { finish = done; }), { intent: { kind: "agents" } }, "UTC");
    t.c.type("show Uma"); await t.c.send("UTC");
    expect([t.calls.length, t.c.state().busy]).toEqual([0, true]);
    finish(); await work;
    expect([t.calls.map((x) => x.body), t.c.state().busy, t.c.state().text]).toEqual([[{ zone: "UTC", intent: { kind: "agents" } }], false, "show Uma"]);
    await t.c.after(async () => { throw new Error("no"); }, { intent: { kind: "agents" } }, "UTC");
    expect([t.calls.length, t.c.state().busy]).toEqual([1, false]);
  });
});

describe("CP-11: the AI notice", () => {
  it("shows once per member and phone, and again after a sign-out or when the phone cannot tell", async () => {
    let held: string | null = null;
    const store = { read: async () => held, write: async (v: string) => { held = v; }, clear: async () => { held = null; } }, notice = createNotice(store);
    expect(await notice.due("a")).toBe(true);
    await notice.seen("a");
    expect([await notice.due("a"), await notice.due("b")]).toEqual([false, true]);
    await notice.forget();
    expect(await notice.due("a")).toBe(true);
    expect(await createNotice({ ...store, read: async () => { throw new Error("locked"); } }).due("a")).toBe(true);
  });
});

describe("CP-16: the model", () => {
  const terms = { provider: "cerebras", wordingVersion: COMPANION_WORDING_VERSION }, model = { ...terms, agreed: false, state: "on" as const };
  const reading = (body: unknown) => {
    const fetch = vi.fn<Fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
    return { fetch, api: createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } }) };
  };
  it("keeps the companion on when it cannot read how the model stands", async () => {
    expect(await reading({ on: true }).api.companion()).toEqual({ on: true, model: null });
    expect(await reading({ on: true, model }).api.companion()).toEqual({ on: true, model });
    expect(await reading({ on: true, model: { ...model, state: "paused" } }).api.companion()).toEqual({ on: true, model: null });
  });
  it("offers it only to who can turn it on, and only with words it knows", () => {
    expect(modelOffer(model, false)?.agree).toBe("Agree");
    expect(modelOffer({ ...model, state: "off" }, true)?.body.join(" ")).toContain("Cerebras");
    for (const [m, owner] of [[null, true], [{ ...model, agreed: true }, true], [{ ...model, state: "off" as const }, false],
      [{ ...model, state: "stopped" as const }, true], [{ ...model, provider: "someone" }, true], [{ ...model, wordingVersion: 999 }, true]] as const)
      expect(modelOffer(m, owner)).toBeNull();
  });
  it("sends the terms, the way back and a report without any words", async () => {
    const { fetch, api } = reading({}), o = { idempotencyKey: "key" };
    await api.agreeCompanion(terms, o); await api.revokeCompanion(o); await api.reportCompanion({ reportId: id(8), reason: "harmful" }, o);
    expect(fetch.mock.calls.map(([url, init]) => [init.method, url.slice(16), init.body ? JSON.parse(String(init.body)) : null])).toEqual([
      ["POST", "/v1/companion/agreement", terms], ["DELETE", "/v1/companion/agreement", null], ["POST", "/v1/companion/reports", { reportId: id(8), reason: "harmful" }]]);
    expect(await reading({ ...answer(), reportId: id(8) }).api.companionTurn({ zone: "UTC", say: "x" }, o)).toEqual(answer({ reportId: id(8) }));
  });
  it("asks the same sentence again under a new key after Agree, and not after a refusal", async () => {
    const t = companion(answer({ intent: null, cards: [] }), answer());
    t.c.type("anyone been in touch"); await t.c.send("UTC");
    const { asked } = t.c.state();
    expect([asked, t.c.state().later]).toEqual([{ say: "anyone been in touch" }, false]);
    await t.c.after(async () => { throw new Error("refused"); }, asked!, "UTC"); expect(t.calls).toHaveLength(1);
    await t.c.after(async () => undefined, asked!, "UTC");
    expect([t.calls.map((x) => x.key), t.calls[1]!.body]).toEqual([["key-1", "key-2"], { zone: "UTC", say: "anyone been in touch" }]);
    t.c.notNow(); expect(t.c.state().later).toBe(true);
  });
});

describe("CP-19: a spoken sentence", () => {
  it("is sent once with its own key, keeps the box, and only its answer is read", async () => {
    const onSpoken = vi.fn(), calls: { body: TurnRequest; key: string }[] = [], replies: (Answer | Error)[] = [answer(), new ApiError("network", "offline"), answer({ text: "Two." }), answer()];
    let n = 0;
    const c = createCompanion({ newId: () => `key-${++n}`, now: () => 1, onWrote: () => {}, onSpoken, api: { companionTurn: async (body: TurnRequest, o: { idempotencyKey: string }) => {
      calls.push({ body, key: o.idempotencyKey }); const next = replies.shift()!; if (next instanceof Error) throw next; return next;
    } } });
    c.type("show Uma"); await c.say(" show Uma ", "UTC");
    expect([c.state().text, c.state().askedAloud, onSpoken.mock.calls.length]).toEqual(["show Uma", true, 1]);
    await c.say("tell her that it is ready", "UTC");
    expect([c.state().failedAloud, onSpoken.mock.calls.length]).toEqual([true, 1]);
    await c.again("UTC");
    expect([calls.map((x) => x.key), calls[2]!.body, onSpoken.mock.calls.length]).toEqual([["key-1", "key-2", "key-2"], { zone: "UTC", say: "tell her that it is ready", about: id(5) }, 2]);
    await c.send("UTC");
    expect([c.state().askedAloud, onSpoken.mock.calls.length]).toEqual([false, 2]);
  });
  it("the same words said again are a new sentence, also when the first answer was lost", async () => {
    const keys: string[] = [];
    let n = 0;
    const c = createCompanion({ newId: () => `key-${++n}`, now: () => 1, onWrote: () => {}, api: { companionTurn: async (_: TurnRequest, o: { idempotencyKey: string }) => {
      keys.push(o.idempotencyKey); throw new ApiError("network", "offline");
    } } });
    await c.say("tell Uma that it is ready", "UTC"); await c.again("UTC"); await c.say("tell Uma that it is ready", "UTC"); await c.again("UTC");
    expect(keys).toEqual(["key-1", "key-1", "key-2", "key-2"]);
  });
  it("Edit puts the words in the box and loses nothing there", () => {
    const { c } = companion();
    c.edit("show Uma"); expect(c.state().text).toBe("show Uma");
    c.edit("show Ben"); expect(c.state().text).toBe("show Uma\nshow Ben");
  });
  it("gives each name of the answer once as a hint", () => {
    expect([namesIn(null), namesIn(answer({ cards: [customer, draft, choice] }))]).toEqual([[], ["Uma"]]);
  });
});
