/** CP-18 to CP-20: one spoken sentence at a time, and its answer read aloud. The phone's parts come in as ports. */
/** Why listening gave no sentence. `off`: Dictation may be off. `cut`: a call or another app took the microphone. */
export type EarProblem = "unavailable" | "off" | "nothing" | "cut" | "failed";
/** `opened`: the microphone is open, so no word is lost from here on. */
export interface EarEvents { opened(): void; heard(words: string, final: boolean): void; ended(): void; failed(why: EarProblem): void }
/** `stop` still gives the last words and then `ended`; `abort` gives nothing that counts. */
export interface Session { stop(): void; abort(): void }
export interface Ear { allow(): Promise<"yes" | "no" | "settings">; listen(names: readonly string[], events: EarEvents): Session }
export interface Mouth { say(text: string, done: () => void): void; stop(): void; /** Waits for the phone's voice. False with a screen reader, which reads the answer itself. */ ready(): Promise<boolean> }

export type VoiceNotice = Exclude<EarProblem, "cut"> | "refused" | "blocked";
export interface VoiceState {
  phase: "idle" | "asking" | "listening" | "finishing";
  words: string; notice: VoiceNotice | null; speaking: boolean;
  /** "Read answers aloud". */
  aloud: boolean;
}
export interface Voice {
  state(): VoiceState;
  subscribe(listener: () => void): () => void;
  talk(names: readonly string[]): Promise<void>;
  done(): void;
  /** Throws the words away and stops the reading. */
  cancel(): void;
  /** Reads the answer to a spoken sentence, when it may. */
  read(text: string): Promise<void>;
  hush(): void;
  /** Home is on the screen, or not any more. */
  home(on: boolean): void;
  /** The app is in front, or in the background. */
  front(on: boolean): void;
  setAloud(on: boolean): Promise<boolean>;
}
/** CP-18 and CP-19. `BACK`: Android puts the app behind its own question about the microphone. */
export const PAUSE_MS = 700, REPLY_PAUSE_MS = 1_600, SILENCE_MS = 8_000, LONGEST_MS = 60_000, LAST_WORDS_MS = 1_500, BACK_MS = 2_000;

/** The verbs of CP-3. Only the length of the pause hangs on this; the server decides what a sentence is. */
const REPLY = /^(?:please )?(?:reply to|write to|tell(?! me\b)|message|text|email|answer|draft a reply to|write a reply to)\b/u;
const bare = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const pauseFor = (words: string) => REPLY.test(bare(words)) ? REPLY_PAUSE_MS : PAUSE_MS;

export function createVoice({ ear, mouth, after, aloud, onHeard }: {
  ear: Ear; mouth: Mouth;
  /** Runs `work` later. Calling the answer stops that. */
  after: (ms: number, work: () => void) => () => void;
  aloud: { read(): Promise<boolean>; write(on: boolean): Promise<void> };
  onHeard: (words: string) => void;
}): Voice {
  const listeners = new Set<() => void>();
  let state: VoiceState = { phase: "idle", words: "", notice: null, speaking: false, aloud: true };
  const set = (next: Partial<VoiceState>) => { state = { ...state, ...next }; for (const l of [...listeners]) l(); };
  let atHome = false, inFront = true, chosen = false, onFront: (() => void) | null = null;
  // A new number makes everything that an earlier try or reading still brings count for nothing.
  let turn = 0, reading = 0, session: Session | null = null, finals: string[] = [], interim = "";
  let endPause = () => {}, endLimit = () => {};
  const setting = aloud.read().then((on) => { if (!chosen) set({ aloud: on }); }, () => undefined);

  const said = () => [...finals, interim].map((w) => w.trim()).filter((w) => w !== "").join(" ");
  function close(notice: VoiceNotice | null) {
    turn++; endPause(); endLimit(); session = null; onFront = null; finals = []; interim = "";
    set({ phase: "idle", words: "", notice });
  }
  function hush() {
    reading++;
    if (!state.speaking) return;
    mouth.stop();
    set({ speaking: false });
  }
  function cancel() {
    hush();
    if (state.phase === "idle") return;
    const open = session;
    close(null);
    open?.abort();
  }
  function finish() {
    const words = said();
    close(bare(words) === "" ? "nothing" : null);
    if (bare(words) !== "") onHeard(words);
  }
  function done() {
    if (state.phase !== "listening") return;
    endPause(); endLimit();
    set({ phase: "finishing" });
    // The last words come after the stop. A phone that never says it is finished does not keep the owner waiting.
    endLimit = after(LAST_WORDS_MS, () => { const open = session; finish(); open?.abort(); });
    session?.stop();
  }
  function heard(words: string, final: boolean) {
    const before = bare(said());
    // iOS 18 can give the same final words twice, or end with an empty one.
    if (!final) interim = words;
    else if (bare(words) === "") { if (interim !== "") finals.push(interim); interim = ""; }
    else { if (interim !== "" || bare(words) !== bare(finals.at(-1) ?? "")) finals.push(words); interim = ""; }
    const now = said();
    set({ words: now });
    // A mark or a capital that is added later is no new word.
    if (state.phase !== "listening" || bare(now) === before) return;
    endPause();
    // A noise that was taken for a word and then taken back is still silence.
    endPause = after(bare(now) === "" ? SILENCE_MS : pauseFor(now), done);
  }
  function opened() {
    if (state.phase !== "asking") return;
    endPause(); endLimit();
    set({ phase: "listening" });
    endPause = after(SILENCE_MS, done);
    endLimit = after(LONGEST_MS, done);
  }
  function listen(names: readonly string[]) {
    const mine = turn, current = () => mine === turn;
    endLimit = after(SILENCE_MS, () => { const open = session; close("failed"); open?.abort(); });
    try {
      const open = ear.listen(names, {
        opened: () => { if (current()) opened(); },
        heard: (words, final) => { if (current()) { opened(); heard(words, final); } },
        ended: () => { if (current()) finish(); },
        failed: (why) => {
          if (!current()) return;
          if (why === "nothing") finish(); // It can say so after words that it did give.
          else close(why === "cut" ? null : why);
        },
      });
      if (current()) session = open; else open.abort();
    } catch { if (current()) close("failed"); }
  }
  return {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => void listeners.delete(listener); },
    async talk(names) {
      if (state.phase !== "idle" || !atHome || !inFront) return;
      hush();
      const mine = ++turn;
      set({ phase: "asking", words: "", notice: null });
      const answer = await ear.allow().catch(() => null);
      if (mine !== turn) return;
      if (answer !== "yes") return close(answer === null ? "failed" : answer === "no" ? "refused" : "blocked");
      if (inFront) return listen(names);
      onFront = () => { onFront = null; endLimit(); listen(names); };
      endLimit = after(BACK_MS, () => close(null));
    },
    done, cancel, hush,
    async read(text) {
      hush();
      const mine = reading;
      await setting;
      const ready = await mouth.ready().catch(() => false);
      if (mine !== reading || !ready || !state.aloud || !atHome || !inFront || state.phase !== "idle") return;
      set({ speaking: true });
      mouth.say(text, () => { if (mine === reading) set({ speaking: false }); });
    },
    home(on) { atHome = on; if (!on) { cancel(); if (state.notice) set({ notice: null }); } },
    front(on) {
      inFront = on;
      if (on) onFront?.();
      else if (state.phase !== "asking" || session) cancel(); // The phone's question itself may cover the app.
    },
    async setAloud(on) {
      chosen = true;
      if (!on) hush();
      set({ aloud: on });
      return aloud.write(on).then(() => true, () => false);
    },
  };
}
