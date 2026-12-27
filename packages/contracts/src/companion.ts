import { z } from "zod";
import { bookingTimeZoneSchema } from "./booking.js";
import { homeBriefingSchema } from "./briefing.js";
import { homeResultsSchema } from "./home.js";
import { MAX_REPLY_LENGTH, replyBodySchema, replyStatusSchema, threadSummarySchema } from "./inbox.js";
import { bookingSummarySchema } from "./intake.js";
import { actionOutSchema, emptyObjectSchema, idSchema, instantSchema, nonnegInt, obj, tenantCmd, trimmedPgText } from "./primitives.js";

/** The companion (companion.md CP-1..CP-10): a sentence or a tap becomes one intent of this list, and only the server acts on it. */
export const MAX_SAY = 5_200, COMPANION_NAME_MAX = 100, COMPANION_CARDS_MAX = 4, COMPANION_CHOICES_MAX = 5;
export const COMPANION_THREADS_SHOWN = 5, COMPANION_BOOKINGS_SHOWN = 10, COMPANION_APPROVALS_SHOWN = 3;

export const companionDaySchema = z.enum(["today", "tomorrow", "week"]);
export type CompanionDay = z.infer<typeof companionDaySchema>;
/** CP-4: which customer. Exactly one of them; `about` is the customer on the screen. */
const who = {
  contactId: idSchema.optional(), name: trimmedPgText(1, COMPANION_NAME_MAX).optional(), about: z.literal(true).optional(),
};
const oneOf = (v: { contactId?: unknown; name?: unknown; about?: unknown }) =>
  [v.contactId, v.name, v.about].filter((x) => x !== undefined).length === 1;
const oneOfMessage = "Name exactly one of contactId, name and about";
const plain = <K extends string>(kind: K) => obj({ kind: z.literal(kind) });

export const companionIntentSchema = z.discriminatedUnion("kind", [
  plain("help"), plain("briefing"), plain("approvals"), plain("inbox"), plain("results"), plain("agents"), plain("stop_agents"),
  obj({ kind: z.literal("bookings"), day: companionDaySchema }),
  obj({ kind: z.literal("customer"), ...who }).refine(oneOf, oneOfMessage),
  obj({ kind: z.literal("draft_reply"), ...who, body: replyBodySchema }).refine(oneOf, oneOfMessage),
  obj({ kind: z.literal("undo_draft"), replyId: idSchema }),
]);
export type CompanionIntent = z.infer<typeof companionIntentSchema>;
export type CompanionIntentKind = CompanionIntent["kind"];
export const COMPANION_INTENT_KINDS = Object.freeze([
  "help", "briefing", "approvals", "inbox", "bookings", "results", "customer", "agents", "stop_agents", "draft_reply", "undo_draft",
] as const satisfies readonly CompanionIntentKind[]);

/** CP-1: a sentence, or the complete intent of a tapped button. */
export const companionTurnRequestSchema = z.union([
  obj({ zone: bookingTimeZoneSchema, say: z.string().trim().min(1).max(MAX_SAY), about: idSchema.optional() }),
  obj({ zone: bookingTimeZoneSchema, intent: companionIntentSchema }),
]);
export type CompanionTurnRequest = z.input<typeof companionTurnRequestSchema>;

const card = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) => obj({ kind: z.literal(kind), ...shape });
export const companionChoiceSchema = obj({ label: z.string().min(1).max(600), intent: companionIntentSchema });
export type CompanionChoice = z.infer<typeof companionChoiceSchema>;
/** CP-9. Text from a record is plain text. The `approvals` card names IDs only: the app reads each approval itself (OA-9, OA-12). */
export const companionCardSchema = z.discriminatedUnion("kind", [
  card("briefing", { briefing: homeBriefingSchema }),
  card("approvals", { pending: nonnegInt, ids: z.array(idSchema).max(COMPANION_APPROVALS_SHOWN) }),
  card("threads", { waiting: nonnegInt, threads: z.array(threadSummarySchema).max(COMPANION_THREADS_SHOWN) }),
  card("bookings", { day: companionDaySchema, bookings: z.array(bookingSummarySchema).max(COMPANION_BOOKINGS_SHOWN), more: z.boolean() }),
  card("results", { results: homeResultsSchema }),
  card("customer", {
    contactId: idSchema, name: z.string(), email: z.string().nullable(), phone: z.string().nullable(),
    nextBooking: bookingSummarySchema.nullable(), threadId: z.string().nullable(),
  }),
  card("agents", {
    stopped: z.boolean(), revision: nonnegInt, since: instantSchema.nullable(), heldCount: nonnegInt,
    canStop: z.boolean(), canResume: z.boolean(),
  }),
  card("draft", {
    replyId: idSchema, contactId: idSchema, name: z.string(), threadId: z.string().nullable(), subject: z.string(), body: z.string(),
    status: replyStatusSchema, waiting: z.boolean(), canUndo: z.boolean(),
  }),
  card("choice", { body: z.string().max(MAX_REPLY_LENGTH).nullable(), choices: z.array(companionChoiceSchema).min(1).max(COMPANION_CHOICES_MAX) }),
]);
export type CompanionCard = z.infer<typeof companionCardSchema>;
export type CompanionCardKind = CompanionCard["kind"];
export type CompanionCardOf<K extends CompanionCardKind> = Extract<CompanionCard, { kind: K }>;

export const companionAnswerSchema = obj({
  intent: z.enum(COMPANION_INTENT_KINDS).nullable(), text: z.string().min(1).max(1_000),
  cards: z.array(companionCardSchema).max(COMPANION_CARDS_MAX),
  /** CP-16: the model request behind this answer, for "Report this answer". Absent when no model was used. */
  reportId: idSchema.optional(),
});
export type CompanionAnswer = z.infer<typeof companionAnswerSchema>;

/** CP-16. Raise the version whenever a word of `companionDisclosure` changes: every member is then asked again. */
export const COMPANION_WORDING_VERSION = 1;
export const companionProviderSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const PROVIDER_NAMES: Readonly<Record<string, string>> = Object.freeze({ cerebras: "Cerebras", fake: "a test model on this computer" });
export interface CompanionDisclosure { readonly title: string; readonly body: readonly string[]; readonly agree: string }
/** What the member reads before Agree. `null`: this build does not know that provider or wording, so it must not ask. */
export function companionDisclosure(provider: string, wordingVersion: number): CompanionDisclosure | null {
  if (wordingVersion !== COMPANION_WORDING_VERSION || !Object.hasOwn(PROVIDER_NAMES, provider)) return null;
  const name = PROVIDER_NAMES[provider]!;
  return {
    title: "Let the companion ask an AI model?",
    body: [
      `When it does not recognise a sentence, it can ask an AI model run by ${name} what you meant.`,
      "It sends your sentence as you typed it, with today's date and whether a customer is open on your screen. "
        + "A name or a message you typed is part of that. Nothing is added from your customer list.",
      "The model only picks what to show you. It can't send, approve or change anything. You can turn this off for yourself in Account.",
    ],
    agree: "Agree",
  };
}
/** CP-16. `off`: only an owner's Agree turns it on. `stopped`: an owner has to resume the agents or this one first. */
export const companionModelStatusSchema = obj({
  provider: companionProviderSchema, wordingVersion: z.number().int().min(1), agreed: z.boolean(), state: z.enum(["on", "off", "stopped"]),
});
export type CompanionModelStatus = z.infer<typeof companionModelStatusSchema>;
export const COMPANION_AGREE_ACTION = "companion.agreement.give", COMPANION_REVOKE_ACTION = "companion.agreement.revoke";
export const COMPANION_REPORT_ACTION = "companion.answer.report", COMPANION_TARGET = "companion";
const companionCmd = tenantCmd(COMPANION_TARGET);
export const agreeCompanionRequestSchema = obj({ provider: companionProviderSchema, wordingVersion: z.number().int().min(1).max(1_000_000) });
export type AgreeCompanionRequest = z.infer<typeof agreeCompanionRequestSchema>;
export const agreeCompanionCommandSchema = companionCmd(COMPANION_AGREE_ACTION, agreeCompanionRequestSchema);
export const revokeCompanionCommandSchema = companionCmd(COMPANION_REVOKE_ACTION, emptyObjectSchema);
export const companionAgreementOutputSchema = actionOutSchema(obj({ agreed: z.boolean() }));
export const companionReportReasonSchema = z.enum(["wrong_meaning", "wrong_customer", "harmful", "other"]);
export type CompanionReportReason = z.infer<typeof companionReportReasonSchema>;
export const reportCompanionRequestSchema = obj({ reportId: idSchema, reason: companionReportReasonSchema });
export type ReportCompanionRequest = z.infer<typeof reportCompanionRequestSchema>;
export const reportCompanionCommandSchema = companionCmd(COMPANION_REPORT_ACTION, reportCompanionRequestSchema);
export const companionReportOutputSchema = actionOutSchema(obj({ reported: z.literal(true) }));
/** `model` is there only while `COMPANION_MODEL=on` (CP-16). */
export const companionStatusSchema = obj({ on: z.boolean(), model: companionModelStatusSchema.optional() });
export type CompanionStatus = z.infer<typeof companionStatusSchema>;
