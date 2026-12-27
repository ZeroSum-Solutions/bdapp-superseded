import { createIntentKeys } from "@zs/client";
import { companionDisclosure, type CompanionDisclosure, type CompanionIntent, type CompanionModelStatus } from "@zs/contracts";
import type { Answer, OwnerApi, TurnRequest } from "./api";
import type { SecretStore } from "./session";

/** CP-6: how long the app offers Undo after a draft was saved. */
export const UNDO_MS = 60_000;
export type Asked = { say: string; about?: string } | { intent: CompanionIntent };
export interface CompanionState {
  text: string; busy: boolean; answer: Answer | null; error: unknown;
  /** The last request, while it has no answer yet: what "Try again" sends. */
  failed: Asked | null;
  /** When the answer on the screen came, and what it answers. */
  at: number; asked: Asked | null;
  /** CP-19: whether the answer on the screen, and the request without an answer, came from a spoken sentence. */
  askedAloud: boolean; failedAloud: boolean;
  /** "Not now" to the question about the model: not asked again until the app starts anew. Account still has it. */
  later: boolean;
}
/** The companion of one signed-in person (CP-11). One answer at a time, in memory only: sign-out forgets it. */
export interface Companion {
  state(): CompanionState;
  subscribe(listener: () => void): () => void;
  type(text: string): void;
  /** Sends what the box holds. */
  send(zone: string): Promise<void>;
  /** CP-19: a spoken sentence. What stands in the box stays there. */
  say(words: string, zone: string): Promise<void>;
  /** Puts words in the box to change them, after what stands there. */
  edit(words: string): void;
  tap(intent: CompanionIntent, zone: string): Promise<void>;
  again(zone: string): Promise<void>;
  /** Another write of a card, then the turn that shows how things stand. Nothing else starts in between. */
  after(work: () => Promise<unknown>, next: Asked, zone: string): Promise<void>;
  back(): void;
  notNow(): void;
  /** The member acted on this reply elsewhere, so an answer about it no longer tells how it stands. */
  acted(replyId: string): void;
}
const WRITES: readonly string[] = ["draft_reply", "undo_draft", "stop_agents"];
/** CP-3: "him", "her" and "this customer" mean the customer whose card is on the screen. */
export const aboutOf = (answer: Answer | null) => answer?.cards.find((c) => c.kind === "customer")?.contactId;
export const undoUntil = ({ answer, at }: Pick<CompanionState, "answer" | "at">) => answer?.intent === "draft_reply" ? at + UNDO_MS : 0;

export function createCompanion({ api, newId, now, onWrote, onSpoken }: {
  api: Pick<OwnerApi, "companionTurn">; newId: () => string; now: () => number; onWrote: () => void;
  /** CP-20: the answer to a spoken sentence came, and shows. */
  onSpoken?: (answer: Answer) => void;
}): Companion {
  const keys = createIntentKeys(newId), listeners = new Set<() => void>(), acted = new Set<string>();
  let state: CompanionState = { text: "", busy: false, answer: null, error: null, failed: null, at: 0, asked: null, askedAloud: false, failedAloud: false, later: false };
  const set = (next: Partial<CompanionState>) => { state = { ...state, ...next }; for (const l of [...listeners]) l(); };
  // CP-19: the same words said again are a new sentence. Only "Try again" repeats the one before.
  let spoken = 0;
  async function turn(asked: Asked, zone: string, aloud = false) {
    if (state.busy) return;
    acted.clear();
    set({ busy: true, error: null, failed: null });
    const intent = aloud ? { asked, spoken } : asked;
    // The key belongs to the words, not to the zone, which can become known between two tries.
    try {
      const answer = await api.companionTurn({ zone, ...asked } satisfies TurnRequest, { idempotencyKey: keys.keyFor(intent) });
      keys.settle(intent);
      // What was typed while it ran is a new sentence and stays.
      const sent = !aloud && "say" in asked && state.text.trim() === asked.say;
      // Decided elsewhere while this ran: the answer may be older than the decision.
      const old = answer.cards.some((c) => c.kind === "draft" && acted.has(c.replyId));
      set({ busy: false, answer: old ? null : answer, at: now(), asked, askedAloud: aloud, ...(sent ? { text: "" } : {}) });
      if (answer.intent !== null && WRITES.includes(answer.intent)) onWrote();
      if (aloud && !old) onSpoken?.(answer);
    } catch (error) {
      keys.settle(intent, error);
      set({ busy: false, error, failed: asked, failedAloud: aloud });
      onWrote(); // It may have been done, with only its answer lost.
    }
  }
  const sentence = async (words: string, zone: string, aloud: boolean) => {
    const say = words.trim(), about = aboutOf(state.answer);
    if (say !== "") await turn({ say, ...(about ? { about } : {}) }, zone, aloud);
  };
  return {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => void listeners.delete(listener); },
    type(text) { set({ text }); },
    send: (zone) => sentence(state.text, zone, false),
    async say(words, zone) { if (state.busy) return; spoken++; await sentence(words, zone, true); },
    edit(words) { set({ text: state.text.trim() === "" ? words : `${state.text.trimEnd()}\n${words}` }); },
    tap: (intent, zone) => turn({ intent }, zone),
    async again(zone) { if (state.failed) await turn(state.failed, zone, state.failedAloud); },
    async after(work, next, zone) {
      if (state.busy) return;
      set({ busy: true });
      const aloud = next === state.asked && state.askedAloud;
      const done = await work().then(() => true, () => false); // Who gave the work shows its error.
      set({ busy: false });
      if (done) await turn(next, zone, aloud);
    },
    back() { set({ answer: null, error: null, failed: null }); },
    notNow() { set({ later: true }); },
    acted(replyId) { acted.add(replyId); if (state.answer?.cards.some((c) => c.kind === "draft" && c.replyId === replyId)) set({ answer: null }); },
  };
}

/** CP-18: the names in the answer on the screen, as hints for the phone's recogniser. */
export const namesIn = (answer: Answer | null): string[] => [...new Set((answer?.cards ?? []).flatMap((c) =>
  c.kind === "customer" || c.kind === "draft" ? [c.name] : c.kind === "bookings" ? c.bookings.map((b) => b.customer?.name ?? "")
    : c.kind === "threads" ? c.threads.map((t) => t.name) : []))].filter((n) => n !== "");

/** CP-16: what to read before Agree, or null when there is nothing to ask: agreed, stopped, only an owner can turn it on, or
 *  a provider or wording that this version of the app does not know. */
export const modelOffer = (model: CompanionModelStatus | null, owner: boolean): CompanionDisclosure | null =>
  model && !model.agreed && (model.state === "on" || (model.state === "off" && owner)) ? companionDisclosure(model.provider, model.wordingVersion) : null;

/** CP-11: the notice shows once per member and phone. A phone that cannot tell shows it again. */
export const createNotice = (store: SecretStore) => ({
  due: async (memberId: string) => await store.read().catch(() => null) !== memberId,
  seen: (memberId: string) => store.write(memberId).catch(() => undefined),
  forget: () => store.clear().catch(() => undefined),
});
