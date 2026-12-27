import { describe, expect, it, vi } from "vitest";
import { CLOSE_MS, createEar, type SpeechModule } from "../src/lib/ear";
import { BACK_MS, createVoice, LAST_WORDS_MS, LONGEST_MS, PAUSE_MS, pauseFor, REPLY_PAUSE_MS, SILENCE_MS, type EarEvents } from "../src/lib/voice";

function clock() {
  let now = 0, n = 0;
  const due = new Map<number, { at: number; work: () => void }>();
  return {
    waiting: () => due.size,
    after: (ms: number, work: () => void) => { const id = n++; due.set(id, { at: now + ms, work }); return () => void due.delete(id); },
    tick(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...due].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]); now = next[1].at; next[1].work();
      }
      now = end;
    },
  };
}
function voice(o: { allow?: () => Promise<"yes" | "no" | "settings">; reader?: boolean; aloud?: () => Promise<boolean> } = {}) {
  const time = clock(), sessions: { events: EarEvents; names: readonly string[]; stop: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> }[] = [];
  const onHeard = vi.fn(), said: { text: string; done: () => void }[] = [], stopped = vi.fn(), write = vi.fn(async () => {});
  const v = createVoice({
    after: time.after, onHeard,
    ear: { allow: o.allow ?? (async () => "yes"), listen(names, events) { const s = { events, names, stop: vi.fn(), abort: vi.fn() }; sessions.push(s); return s; } },
    mouth: { say: (text, done) => void said.push({ text, done }), stop: stopped, ready: async () => !(o.reader ?? false) },
    aloud: { read: o.aloud ?? (async () => true), write },
  });
  v.home(true);
  return { v, time, sessions, onHeard, said, stopped, write, talk: async (...names: string[]) => { await v.talk(names); const s = sessions.at(-1)!; s.events.opened(); return s; } };
}
const quiet = { phase: "idle", words: "", notice: null };

describe("CP-18: listening", () => {
  it("starts with Talk only, gives the names on, and shows the words", async () => {
    const t = voice();
    expect(t.sessions).toHaveLength(0);
    const s = await t.talk("Uma");
    expect([s.names, t.v.state().phase]).toEqual([["Uma"], "listening"]);
    s.events.heard("show", false); s.events.heard("show Uma", false);
    expect(t.v.state().words).toBe("show Uma");
  });
  it("Done sends the last words that come after it, once", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("show", false); t.v.done(); t.v.done();
    expect([s.stop.mock.calls.length, t.v.state().phase]).toEqual([1, "finishing"]);
    s.events.heard("Show Uma.", true); s.events.ended(); s.events.ended(); s.events.heard("more", true);
    expect(t.onHeard.mock.calls).toEqual([["Show Uma."]]);
    expect(t.v.state()).toMatchObject(quiet);
    t.time.tick(LONGEST_MS);
    expect(t.onHeard).toHaveBeenCalledOnce();
  });
  it("does not wait for a phone that never says it is finished", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("show Uma", false); t.v.done(); t.time.tick(LAST_WORDS_MS);
    expect([t.onHeard.mock.calls, s.abort.mock.calls.length]).toEqual([[["show Uma"]], 1]);
  });
  it("ends after 8 seconds without a word, and after 60 seconds with words", async () => {
    const t = voice(), s = await t.talk();
    t.time.tick(SILENCE_MS - 1); expect(s.stop).not.toHaveBeenCalled();
    t.time.tick(1); s.events.ended();
    expect([t.v.state().notice, t.onHeard.mock.calls.length]).toEqual(["nothing", 0]);
    const long = await t.talk();
    for (let i = 0; i < LONGEST_MS / 500; i++) { long.events.heard(`word ${i}`, false); t.time.tick(500); }
    expect(long.stop).toHaveBeenCalledOnce();
  });
  it.each([["Cancel", "cancel"], ["leaving Home", "home"], ["the background", "front"]] as const)("%s throws the words away, also a late one", async (_, how) => {
    const t = voice(), s = await t.talk();
    s.events.heard("tell Uma that", false);
    if (how === "cancel") t.v.cancel(); else t.v[how](false);
    expect(s.abort).toHaveBeenCalledOnce();
    s.events.heard("tell Uma that it is ready", true); s.events.ended(); t.time.tick(LONGEST_MS);
    expect([t.onHeard.mock.calls.length, t.v.state()]).toEqual([0, { ...quiet, speaking: false, aloud: true }]);
  });
  it("a call throws the words away without a word about it", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("show Uma", false); s.events.failed("cut"); s.events.ended();
    expect([t.onHeard.mock.calls.length, t.v.state().notice]).toEqual([0, null]);
  });
  it.each(["unavailable", "off", "failed"] as const)("says why it cannot listen: %s", async (why) => {
    const t = voice(), s = await t.talk();
    s.events.failed(why); s.events.ended();
    expect(t.v.state()).toMatchObject({ phase: "idle", notice: why });
    t.v.home(false); expect(t.v.state().notice).toBeNull();
  });
  it("says that it listens only once the microphone is open, and gives up on one that never opens", async () => {
    const t = voice();
    await t.v.talk([]);
    expect(t.v.state().phase).toBe("asking");
    t.time.tick(SILENCE_MS);
    expect([t.v.state().phase, t.v.state().notice, t.sessions[0]!.abort.mock.calls.length]).toEqual(["idle", "failed", 1]);
    await t.v.talk([]); t.v.front(false);
    expect([t.v.state().phase, t.sessions[1]!.abort.mock.calls.length]).toEqual(["idle", 1]);
  });
  it("a refusal listens to nothing and says so", async () => {
    for (const [answer, notice] of [["no", "refused"], ["settings", "blocked"]] as const) {
      const t = voice({ allow: async () => answer });
      await t.v.talk([]);
      expect([t.sessions.length, t.v.state().notice]).toEqual([0, notice]);
    }
  });
  it("an answer about the microphone after sign-out starts nothing", async () => {
    let say = (_: "yes") => {};
    const t = voice({ allow: () => new Promise((r) => { say = r; }) }), asked = t.v.talk([]);
    t.v.home(false); say("yes"); await asked;
    expect([t.sessions.length, t.v.state().phase]).toEqual([0, "idle"]);
  });
  it("the phone's question can put the app behind it, and listening waits until the app is back", async () => {
    let say = (_: "yes") => {};
    const t = voice({ allow: () => new Promise((r) => { say = r; }) });
    let asked = t.v.talk([]);
    t.v.front(false); say("yes"); await asked;
    expect(t.sessions).toHaveLength(0);
    t.v.front(true); t.sessions[0]!.events.opened(); expect([t.sessions.length, t.v.state().phase]).toEqual([1, "listening"]);
    t.v.cancel();
    asked = t.v.talk([]); t.v.front(false); say("yes"); await asked;
    t.time.tick(BACK_MS); t.v.front(true);
    expect([t.sessions.length, t.v.state().phase, t.time.waiting()]).toEqual([1, "idle", 0]);
  });
});

describe("CP-19: the sentence", () => {
  it("waits longer for a reply than for a question", () => {
    for (const w of ["Tell Uma that", "please text Ben", "Reply to Uma, saying", "answer Uma"]) expect(pauseFor(w)).toBe(REPLY_PAUSE_MS);
    for (const w of ["tell me about Uma", "show Uma", "textiles", "what is waiting"]) expect(pauseFor(w)).toBe(PAUSE_MS);
  });
  it("a pause after the last new word ends it; a mark or a capital is no new word", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("show", false); t.time.tick(PAUSE_MS - 1);
    s.events.heard("show Uma", false); t.time.tick(PAUSE_MS - 1); expect(s.stop).not.toHaveBeenCalled();
    s.events.heard("Show Uma.", false); t.time.tick(1); expect(s.stop).toHaveBeenCalledOnce();
  });
  it("a noise that is taken back is still silence", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("a", false); s.events.heard("", false); t.time.tick(SILENCE_MS - 1); expect(s.stop).not.toHaveBeenCalled();
    t.time.tick(1); expect(s.stop).toHaveBeenCalledOnce();
  });
  it("joins the parts, and takes a part that comes twice once", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("Tell Uma", false); s.events.heard("Tell Uma that", true); s.events.heard("Tell Uma that", true);
    s.events.heard(" it is ready", false); s.events.heard("", true); s.events.ended();
    expect(t.onHeard).toHaveBeenCalledWith("Tell Uma that it is ready");
  });
  it("only marks are no sentence", async () => {
    const t = voice(), s = await t.talk();
    s.events.heard("…", true); s.events.ended();
    expect([t.onHeard.mock.calls.length, t.v.state().notice]).toEqual([0, "nothing"]);
  });
});

describe("CP-20: reading aloud", () => {
  it("reads, and says when it is done", async () => {
    const t = voice();
    await t.v.read("This is Uma.");
    expect([t.said[0]!.text, t.v.state().speaking]).toEqual(["This is Uma.", true]);
    t.said[0]!.done(); expect(t.v.state().speaking).toBe(false);
  });
  it.each(["hush", "talk", "home", "front", "read", "off"] as const)("%s stops it, and the end of the old one changes nothing", async (how) => {
    const t = voice();
    await t.v.read("One.");
    if (how === "hush") t.v.hush(); else if (how === "talk") await t.v.talk([]); else if (how === "read") await t.v.read("Two."); else if (how === "off") await t.v.setAloud(false); else t.v[how](false);
    expect(t.stopped).toHaveBeenCalledOnce();
    t.said[0]!.done(); expect(t.v.state().speaking).toBe(how === "read");
  });
  it("is silent with a screen reader, when turned off, away from Home and in the background", async () => {
    const reader = voice({ reader: true }), off = voice({ aloud: async () => false }), away = voice(), behind = voice();
    away.v.home(false); behind.v.front(false);
    for (const t of [reader, off, away, behind]) { await t.v.read("One."); expect(t.said).toHaveLength(0); }
  });
  it("leaving while it still asks the phone says nothing", async () => {
    const t = voice(), reads = t.v.read("One.");
    t.v.home(false); t.v.home(true); await reads;
    expect(t.said).toHaveLength(0);
  });
  it("a choice made before the stored one was read wins, and one that is not saved still holds", async () => {
    let stored = (_: boolean) => {};
    const t = voice({ aloud: () => new Promise((r) => { stored = r; }) });
    t.write.mockRejectedValueOnce(new Error("full"));
    expect(await t.v.setAloud(false)).toBe(false);
    stored(true); await t.v.read("One.");
    expect([t.v.state().aloud, t.said.length]).toEqual([false, 0]);
  });
});

describe("CP-18: the phone's recogniser", () => {
  function phone(os = "ios", version = 26, onPhone = true) {
    const time = clock(), on = new Map<string, Set<(e: never) => void>>(), calls: string[] = [];
    const module: SpeechModule = {
      requestMicrophonePermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true })), supportsOnDeviceRecognition: () => onPhone,
      start: vi.fn(() => void calls.push("start")), stop: () => void calls.push("stop"), abort: () => void calls.push("abort"),
      addListener(name, l) { const all = on.get(name) ?? new Set(); on.set(name, all.add(l)); return { remove: () => void all.delete(l) }; },
    };
    const events = () => ({ opened: vi.fn(), heard: vi.fn(), ended: vi.fn(), failed: vi.fn() });
    return { time, module, calls, events, ear: createEar(module, { os, version }, time.after), emit: (name: string, e: object = {}) => { for (const l of [...on.get(name) ?? []]) l(e as never); } };
  }
  it("always asks for recognition on the phone only", () => {
    const t = phone(); t.ear.listen(["Uma"], t.events());
    expect(t.module.start).toHaveBeenCalledWith(expect.objectContaining({ requiresOnDeviceRecognition: true, lang: "en-US", contextualStrings: ["Uma"] }));
    expect(vi.mocked(t.module.start).mock.calls[0]![0]).not.toHaveProperty("recordingOptions");
  });
  it.each([[32, true], [33, false]])("never starts on Android %i with recognition on the phone %s, and asks for no microphone", async (version, onPhone) => {
    const t = phone("android", version, onPhone), e = t.events();
    expect(await t.ear.allow()).toBe("yes"); t.ear.listen([], e);
    expect([t.calls, e.failed.mock.calls, vi.mocked(t.module.requestMicrophonePermissionsAsync).mock.calls]).toEqual([[], [["unavailable"]], []]);
  });
  it.each([["ios", "not-allowed", "unavailable"], ["ios", "service-not-allowed", "off"], ["android", "service-not-allowed", "unavailable"], ["ios", "interrupted", "cut"], ["ios", "no-speech", "nothing"], ["android", "busy", "failed"], ["ios", "network", "failed"], ["android", "audio-capture", "failed"]])(
    "%s %s means %s, and the end that follows is not told", (os, error, why) => {
      const t = phone(os, 34), e = t.events(); t.ear.listen([], e);
      t.emit("error", { error }); t.emit("end");
      expect([e.failed.mock.calls, e.ended.mock.calls]).toEqual([[[why]], []]);
    });
  it("the next session waits for the end of the one before, so that end does not close it", () => {
    const t = phone(), a = t.events(), b = t.events();
    t.ear.listen([], a).abort(); t.ear.listen([], b);
    expect(t.calls).toEqual(["start", "abort"]);
    t.emit("end"); expect([t.calls, b.ended.mock.calls.length]).toEqual([["start", "abort", "start"], 0]);
    t.emit("audiostart"); expect([a.opened.mock.calls.length, b.opened.mock.calls.length]).toEqual([0, 1]);
    t.emit("result", { isFinal: true, results: [{ transcript: "show Uma" }] }); t.emit("end");
    expect([a.heard.mock.calls, b.heard.mock.calls, b.ended.mock.calls.length]).toEqual([[], [["show Uma", true]], 1]);
  });
  it("a session that ends twice does not close the next one", () => {
    const t = phone("android", 34), a = t.events(), b = t.events(), first = t.ear.listen([], a);
    t.emit("audiostart"); first.abort(); t.ear.listen([], b);
    // Its own end was on the way already; the abort adds an error and another end.
    t.emit("end"); t.emit("error", { error: "aborted" }); t.emit("end");
    t.emit("audiostart"); t.emit("result", { isFinal: false, results: [{ transcript: "show" }] });
    expect([t.calls, b.failed.mock.calls, b.ended.mock.calls, b.opened.mock.calls.length, b.heard.mock.calls]).toEqual([["start", "abort", "start"], [], [], 1, [["show", false]]]);
    t.emit("end"); expect(b.ended).toHaveBeenCalledOnce();
  });
  it("one that never ends blocks the next for a second at most, and one given up while it waits never starts", () => {
    const t = phone(); t.ear.listen([], t.events()).abort();
    t.ear.listen([], t.events()).abort(); t.ear.listen([], t.events());
    expect(t.calls).toEqual(["start", "abort"]);
    t.time.tick(CLOSE_MS); expect(t.calls).toEqual(["start", "abort", "start"]);
  });
});
