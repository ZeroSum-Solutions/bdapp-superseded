// The phrase match of the companion (companion.md CP-3). Pure: the same text gives the same answer, and nothing is guessed.
import { COMPANION_NAME_MAX, isPostgresText, MAX_REPLY_LENGTH, replyBodySchema, type CompanionDay, type CompanionIntent, type CompanionIntentKind } from "@zs/contracts";

/** A complete intent, or what the sentence asked for and why it cannot be done as written. */
export type PhraseMatch = { readonly intent: CompanionIntent } | { readonly kind: CompanionIntentKind; readonly text: string };

const END = /[\s.!?,;:…]+$/u;
/** Case is left alone here and ignored by the patterns, so that a name is shown the way it was typed. */
const fold = (raw: string): string => {
  const text = raw.normalize("NFC").replace(/[‘’ʼ]/gu, "'").replace(/[“”]/gu, "\"").replace(/\s+/gu, " ").trim();
  return text.replace(END, "").replace(/^please,? /iu, "").replace(/,? please$/iu, "").replace(END, "");
};
const whole = (pattern: string) => new RegExp(`^(?:${pattern})$`, "iu");
const MY = "(?:(?:my|the) )?", SHOW = "(?:show (?:me )?)?", WHAT = "what(?:'?s| is)", WHO = "who(?:'?s| is)";
const DAY = "(today|tomorrow|this week)", BOOKINGS = "(?:bookings|appointments|calendar|schedule)";

const PLAIN: readonly (readonly [Exclude<CompanionIntentKind, "bookings" | "customer" | "draft_reply" | "undo_draft">, RegExp])[] = [
  ["help", whole("help|what can (?:you do|i (?:ask|say))")],
  ["briefing", whole(`(?:(?:show(?: me)?|read|open) )?${MY}briefing|brief me|${WHAT} new|good morning|what needs me|what needs my attention`)],
  ["approvals", whole(`${SHOW}${MY}approvals|what needs (?:my )?approval|what needs approving|${WHAT} waiting(?: for me)?`
    + "|approve(?: (?:it|that|this|all|everything|them))?|yes|yes,? send it|send (?:it|that|this|them)|go ahead|do it|confirm|reject it")],
  ["inbox", whole(`${SHOW}${MY}(?:inbox|messages)|any new messages|${WHO} waiting(?: for a reply)?|who needs a reply`)],
  ["results", whole(`${SHOW}${MY}(?:(?:this week's|weekly) )?results|how (?:did|are) we (?:do|doing)(?: this week)?|how(?:'?s| is) business`)],
  ["agents", whole(`${SHOW}${MY}agents|are the agents (?:running|stopped|working|on|off)|agent status|stop|(?:resume|start) ${MY}agents`)],
  ["stop_agents", whole(`(?:stop|pause) (?:all )?${MY}agents|stop everything`)],
];
const DAYS: readonly RegExp[] = [
  whole(`${SHOW}${MY}${BOOKINGS}(?: (?:for )?${DAY})?`), whole(`${WHAT} on(?: my calendar)?(?: ${DAY})?`),
  whole(`${WHO} coming(?: in)?(?: ${DAY})?`), whole("(today|tomorrow|this week)'s (?:bookings|appointments)"),
];
const CUSTOMER = whole(`(?:show(?: me)?|find|open|${WHO}|look up|tell me about|customer) (.+)`);
const VERB = "(?:reply to|write to|tell|message|text|email|answer|draft a reply to|write a reply to)";
const REPLY = whole(`${VERB}(?: (.*))?`);
const OPENING = new RegExp(`^(?:please,? )?${VERB} `.replaceAll(" ", "\\s+"), "iu"), HINGE = /\s(?:that|saying),?\s/iu;
const TELL_ME = /^(?:please,?\s+)?tell\s+me(?![\p{L}\p{N}])/iu, TIME = /(?<=\d):(?=\d)/gu;
/** Speech has no colon, so the first "that" or "saying" can stand for it. A written colon wins, so a customer "All That Jazz" is never
 *  cut in two. The one in "10:30" is part of a time. "tell me …" asks for something and replies to nobody. */
const spoken = (text: string): { name: string; body: string } | null => {
  const opening = OPENING.exec(text), rest = opening ? text.slice(opening[0].length) : "", hinge = HINGE.exec(rest);
  if (!hinge) return null;
  const name = fold(rest.slice(0, hinge.index)), body = rest.slice(hinge.index + hinge[0].length).trim();
  return name === "" || body === "" || name.includes(":") || rest.replace(TIME, "").includes(":") || /^me(?![\p{L}\p{N}])/iu.test(name) ? null
    : { name, body: body.replace(/^./u, (letter) => letter.toUpperCase()) };
};
const ABOUT = /^(?:them|him|her)$/iu;
const dayOf = (word: string | undefined): CompanionDay => {
  const day = word?.toLowerCase();
  return day === "tomorrow" ? "tomorrow" : day === "this week" ? "week" : "today";
};

type Who = { readonly about: true } | { readonly name: string };
/** CP-7. `null` when no customer is named, a sentence when the name cannot be used. */
const whoOf = (name: string | undefined, onScreen: boolean): Who | string | null => {
  if (!name) return null;
  if (ABOUT.test(name)) return onScreen ? { about: true } : "Which customer? Say their name.";
  if (!isPostgresText(name)) return "That name holds a character that cannot be used.";
  return name.length > COMPANION_NAME_MAX ? "That name is too long." : { name };
};

export function matchPhrase(say: string, onScreen: boolean): PhraseMatch | null {
  // The body first: it is the owner's own text and is matched against nothing.
  const asks = TELL_ME.test(say.trim()), said = asks ? null : spoken(say.trim()), colon = say.indexOf(":"), reply = asks || said || colon < 0 ? null : REPLY.exec(fold(say.slice(0, colon)));
  if (said || reply) {
    const who = whoOf(said ? said.name : reply![1], onScreen), written = said ? said.body : say.slice(colon + 1);
    if (who === null) return { kind: "draft_reply", text: "Which customer? Write their name before the colon." };
    if (typeof who === "string") return { kind: "draft_reply", text: who };
    const body = replyBodySchema.safeParse(written);
    if (body.success) return { intent: { kind: "draft_reply", ...who, body: body.data } };
    const typed = written.trim();
    return { kind: "draft_reply", text: typed === "" ? "Write the reply after the colon."
      : typed.length > MAX_REPLY_LENGTH ? `A reply has at most ${MAX_REPLY_LENGTH.toLocaleString("en-US")} characters.`
        : "The reply holds a character that cannot be saved." };
  }
  const text = fold(say);
  for (const [kind, pattern] of PLAIN) if (pattern.test(text)) return { intent: { kind } };
  for (const pattern of DAYS) {
    const m = pattern.exec(text);
    if (m) return { intent: { kind: "bookings", day: dayOf(m[1]) } };
  }
  const who = whoOf(CUSTOMER.exec(text)?.[1], onScreen);
  if (who === null) return null;
  return typeof who === "string" ? { kind: "customer", text: who } : { intent: { kind: "customer", ...who } };
}
