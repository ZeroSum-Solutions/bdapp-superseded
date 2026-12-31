import * as C from "@zs/contracts";
import { contactName, type IntentKeys, isApiError, type NewContact, toUpsertContactRequest } from "@zs/client";
import { z } from "zod";
import type { Paged, Read, Write } from "./api";
import { readKnown } from "./request";

/** `more`: the server has some that are not in `items`. */
export interface Some<T> { items: T[]; more: boolean }
export interface Added { contact: C.ContactRecord; created: boolean }
export interface CustomersApi {
  list(search: string, cursor: string | null, o?: Read): Promise<Paged<C.ContactRecord>>;
  one(id: string, o?: Read): Promise<C.ContactRecord>;
  deals(contactId: string, o?: Read): Promise<Some<C.DealSummary>>;
  pipelines(o?: Read): Promise<C.PipelineSummary[]>;
  /** Those that have not ended at `now`, the next one first. */
  appointments(contactId: string, now: number, o?: Read): Promise<Some<C.BookingSummary>>;
  add(contact: NewContact, o: Write): Promise<Added>;
}
interface Wire {
  call(method: "POST", path: string, o: { body: unknown; key: string }): Promise<unknown>;
  get<S extends z.ZodType>(path: string, schema: S, o?: Read): Promise<z.output<S>>;
  page(path: string, limit: number, cursor: string | null): string;
}
const LIST_PAGE = 50, CARD_ROWS = 20, enc = encodeURIComponent;
const some = <T>({ items, nextCursor }: Paged<T>): Some<T> => ({ items, more: nextCursor !== null });

export const createCustomersApi = ({ call, get, page }: Wire): CustomersApi => ({
  list: (search, cursor, o) => get(page(`/v1/crm/contacts?sort=name${search ? `&search=${enc(search)}` : ""}`, LIST_PAGE, cursor), C.contactPageSchema, o),
  one: (id, o) => get(`/v1/crm/contacts/${enc(id)}`, C.contactRecordSchema, o),
  deals: async (id, o) => some(await get(page(`/v1/crm/deals?contactId=${enc(id)}`, CARD_ROWS, null), C.dealPageSchema, o)),
  pipelines: async (o) => (await get("/v1/crm/pipelines", z.object({ items: z.array(C.pipelineSummarySchema) }), o)).items,
  appointments: async (id, now, o) =>
    some(await get(page(`/v1/booking/bookings?contactId=${enc(id)}&from=${enc(new Date(now).toISOString())}`, CARD_ROWS, null), C.bookingPageSchema, o)),
  add: async (contact, { idempotencyKey }) =>
    readKnown(C.createOrFindContactOutputSchema, await call("POST", "/v1/crm/contacts", { body: toUpsertContactRequest(contact), key: idempotencyKey })).data.result,
});

/**
 * OA-14: one key for the same details until the server has answered for good. The server ignores the case of an email, so the key
 * does too. "Too many requests" says nothing about an earlier try whose answer was lost.
 */
export async function addCustomer(api: CustomersApi, intents: IntentKeys, contact: NewContact): Promise<Added> {
  const request = toUpsertContactRequest(contact), step = { kind: "add_customer", ...request, email: request.email?.toLowerCase() ?? null };
  try {
    const added = await api.add(contact, { idempotencyKey: intents.keyFor(step) });
    intents.settle(step);
    return added;
  } catch (error) { if (!isApiError(error, "rate_limited")) intents.settle(step, error); throw error; }
}
export const addedText = ({ contact, created }: Added) => created ? `Added ${contactName(contact)}.` : `${contactName(contact)} is already a customer.`;

/** Pages are read one after the other, so a customer whose name changed in between can be on two of them. The later one is newer. */
export const onePerCustomer = (customers: C.ContactRecord[]) => [...new Map(customers.map((c) => [c.id, c])).values()];

export type FormField = "name" | "email" | "phone";
/** The field that the server's answer is about. Null when it is about none of them, and the form says it once. */
export function wrongField(error: unknown): FormField | null {
  const field = isApiError(error, "validation") ? error.field : null;
  return field === "displayName" ? "name" : field === "email" || field === "phone" ? field : null;
}
/** Nothing to open: gone, another business's, not allowed, or a link that is no customer's ID. */
export const noCustomer = (error: unknown) => (["not_found", "forbidden", "validation"] as const).some((kind) => isApiError(error, kind));
export const stageOf = (pipelines: C.PipelineSummary[] | undefined, deal: Pick<C.DealSummary, "pipelineId" | "stageId">) =>
  pipelines?.find((p) => p.id === deal.pipelineId)?.stages.find((s) => s.id === deal.stageId) ?? null;

/** Only the last "@" separates the mailbox from its domain; everything else is escaped. */
export function mailLink(email: string): string {
  const at = email.lastIndexOf("@");
  return `mailto:${encodeURIComponent(email.slice(0, at))}@${encodeURIComponent(email.slice(at + 1))}`;
}
