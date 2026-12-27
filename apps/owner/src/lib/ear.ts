import type { Ear, EarEvents, EarProblem, Session } from "./voice";

/** What this app uses of the native part of expo-speech-recognition 58.2.0. */
export interface SpeechModule {
  requestMicrophonePermissionsAsync(): Promise<{ granted: boolean; canAskAgain: boolean }>;
  supportsOnDeviceRecognition(): boolean;
  start(options: Record<string, unknown>): void;
  stop(): void;
  abort(): void;
  addListener(event: string, listener: (event: never) => void): { remove(): void };
}
export interface Phone { os: string; version: number }
/** Recognisers take only so many hints. */
const NAMES_MAX = 50;
/** How long a new session waits for the end of the one before. */
export const CLOSE_MS = 1_000;

/** The microphone was allowed right before, so "not allowed" here is the recogniser: on iOS this says that it cannot work on the phone alone. */
const problem = (code: string, os: string): EarProblem =>
  code === "no-speech" || code === "speech-timeout" ? "nothing"
    : code === "interrupted" ? "cut"
      : code === "service-not-allowed" && os === "ios" ? "off"
        : ["not-allowed", "service-not-allowed", "language-not-supported"].includes(code) ? "unavailable" : "failed";

export function createEar(module: SpeechModule, phone: Phone, after: (ms: number, work: () => void) => () => void): Ear {
  // The module's events name no session, so a late "end" would close the next one. A session starts only when the last has ended.
  // One session can end twice, by itself and by a stop or abort that came too late. So an end counts only for a session that opened,
  // failed or was told to end, and "aborted", which only an abort of this app causes, never counts as a failure.
  let running = false, waiting: (() => void) | null = null;
  /** Below Android 13 the module leaves out "on the phone only" without a word, and the sound could go to a server. */
  const local = () => phone.os !== "android" || (phone.version >= 33 && module.supportsOnDeviceRecognition());

  function open(names: readonly string[], events: EarEvents): Session {
    let started = false, closed = false, ended = false, mayEnd = false, subs: { remove(): void }[] = [], late = () => {};
    const over = () => {
      if (ended) return;
      ended = true; late();
      for (const s of subs) s.remove();
      running = false;
      const next = waiting;
      waiting = null;
      next?.();
    };
    const tell = (work: () => void) => { if (!closed) work(); };
    /** One that never says its end must not block the next. */
    const leave = () => { late(); late = after(CLOSE_MS, over); };
    const start = () => {
      started = running = true;
      subs = [
        module.addListener("audiostart", () => { mayEnd = true; tell(events.opened); }),
        module.addListener("result", (e: { isFinal: boolean; results: { transcript: string }[] }) => tell(() => events.heard(e.results[0]?.transcript ?? "", e.isFinal))),
        module.addListener("error", (e: { error: string }) => {
          if (e.error === "aborted") return;
          mayEnd = true;
          tell(() => { closed = true; events.failed(problem(e.error, phone.os)); });
          leave();
        }),
        module.addListener("end", () => { if (!mayEnd) return; tell(() => { closed = true; events.ended(); }); over(); }),
      ];
      try {
        module.start({
          lang: "en-US", interimResults: true, continuous: true, requiresOnDeviceRecognition: true, addsPunctuation: true,
          contextualStrings: names.slice(0, NAMES_MAX),
        });
      } catch { over(); tell(() => { closed = true; events.failed("failed"); }); }
    };
    if (running) waiting = start; else start();
    return {
      stop() {
        if (started) { mayEnd = true; if (!ended) module.stop(); return; }
        if (waiting === start) waiting = null;
        tell(() => { closed = true; events.ended(); });
      },
      abort() {
        closed = true;
        if (waiting === start) waiting = null;
        if (started && !ended) { mayEnd = true; leave(); module.abort(); }
      },
    };
  }
  return {
    async allow() {
      if (!local()) return "yes"; // Nothing to ask for: `listen` says that this phone cannot do it.
      const { granted, canAskAgain } = await module.requestMicrophonePermissionsAsync();
      return granted ? "yes" : canAskAgain ? "no" : "settings";
    },
    listen(names, events) {
      if (local()) return open(names, events);
      events.failed("unavailable");
      return { stop() {}, abort() {} };
    },
  };
}
