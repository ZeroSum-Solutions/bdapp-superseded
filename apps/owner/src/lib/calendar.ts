import * as C from "@zs/contracts";
import { addDays, atTime, type IntentKeys, isDefinitive, isStaleRevision, startOfZonedDay, weekdayOf } from "@zs/client";
import { z } from "zod";
import type { Read, Write } from "./api";
import { some, type Some, type Wire } from "./customers";
import { once } from "./once";
import { readKnown } from "./request";

export interface CancelRequest { reason: string | null; notifyCustomer: boolean }
/** `day` is a date in the calendar's own zone (OA-15). */
export interface CalendarApi {
  resources(o?: Read): Promise<C.ResourceSummary[]>;
  booked(resource: Pick<C.ResourceSummary, "id" | "timeZone">, day: string, o?: Read): Promise<Some<C.BookingSummary>>;
  open(resource: Pick<C.ResourceSummary, "id" | "timeZone">, day: string, o?: Read): Promise<C.SlotsResponse["slots"]>;
  one(id: string, o?: Read): Promise<C.BookingDetail>;
  book(request: C.CreateBookingRequest, o: Write): Promise<C.BookingRecord>;
  link(id: string, contactId: string, expectedRevision: number, o: Write): Promise<void>;
  unlink(id: string, expectedRevision: number, o: Write): Promise<void>;
  cancel(id: string, request: CancelRequest, o: Write): Promise<C.CancelBookingResult>;
  mark(id: string, outcome: C.BookingOutcome, o: Write): Promise<{ outcome: C.BookingOutcome; changed: boolean }>;
}
const DAY_ROWS = 100, enc = encodeURIComponent;
const span = (day: string, zone: string) =>
  `from=${enc(startOfZonedDay(day, zone).toISOString())}&to=${enc(startOfZonedDay(addDays(day, 1), zone).toISOString())}`;

export function createCalendarApi({ call, get, page }: Wire): CalendarApi {
  const act = async <S extends z.ZodType>(path: string, schema: S, body: unknown, { idempotencyKey }: Write) =>
    readKnown(schema, await call("POST", path, { body, key: idempotencyKey })).data;
  const at = (id: string) => `/v1/booking/bookings/${enc(id)}`;
  return {
    resources: async (o) => (await get("/v1/booking/resources", z.object({ items: z.array(C.resourceSummarySchema) }), o)).items,
    booked: async (r, day, o) => some(await get(page(`/v1/booking/bookings?resourceId=${enc(r.id)}&${span(day, r.timeZone)}`, DAY_ROWS, null), C.bookingPageSchema, o)),
    open: async (r, day, o) => (await get(`/v1/booking/slots?resourceId=${enc(r.id)}&${span(day, r.timeZone)}&zone=${enc(r.timeZone)}`, C.slotsResponseSchema, o)).slots,
    one: (id, o) => get(at(id), C.bookingDetailSchema, o),
    book: async (request, o) => (await act("/v1/booking/bookings", C.createBookingOutputSchema, request, o)).result,
    link: async (id, contactId, expectedRevision, o) => void await act(`${at(id)}/contact/link`, C.bookingContactOutputSchema, { contactId, expectedRevision }, o),
    unlink: async (id, expectedRevision, o) => void await act(`${at(id)}/contact/unlink`, C.bookingContactOutputSchema, { expectedRevision }, o),
    cancel: async (id, request, o) => (await act(`${at(id)}/cancel`, C.cancelBookingOutputSchema, request, o)).result,
    mark: async (id, outcome, o) => (await act(`${at(id)}/outcome`, C.setBookingOutcomeOutputSchema, { outcome }, o)).result,
  };
}

export interface Picked { id: string; name: string }
/** `added`: whether the customer is on the booking. "unsure" when the answer to that second step was lost. */
export interface Booked { record: C.BookingRecord; customer: Picked | null; added: "none" | "yes" | "no" | "unsure" }
/**
 * OA-15: the time first, under its own key, and then the customer. The second step can fail; it never makes the first one look
 * failed, because the time is taken by then.
 */
export async function bookTime(api: CalendarApi, intents: IntentKeys, request: C.CreateBookingRequest, customer: Picked | null): Promise<Booked> {
  const record = await once(intents, { kind: "book", ...request }, (o) => api.book(request, o));
  if (!customer) return { record, customer, added: "none" };
  const link = { kind: "link", bookingId: record.id, contactId: customer.id, expectedRevision: 0 };
  try {
    await once(intents, link, (o) => api.link(record.id, customer.id, 0, o));
    return { record, customer, added: "yes" };
  } catch (error) {
    // After a lost answer, or when someone was faster, the booking itself says who is on it.
    const sure = isDefinitive(error), stale = isStaleRevision(error);
    if (sure && !stale) return { record, customer, added: "no" };
    try { if ((await api.one(record.id)).customer?.contactId === customer.id) return { record, customer, added: "yes" }; } catch { return { record, customer, added: "unsure" }; }
    return { record, customer, added: sure ? "no" : "unsure" };
  }
}
export function bookedText({ record, customer, added }: Booked, zone: string): string {
  const at = `Booked ${atTime(record.startsAt, zone)}`;
  return added === "yes" ? `${at} for ${customer!.name}.` : added === "no" ? `${at}, but ${customer!.name} was not added to it.`
    : added === "unsure" ? `${at}. We could not check that ${customer!.name} was added to it.` : `${at}.`;
}

/** The seven days, Monday first, that `day` is one of. */
export const weekOf = (day: string) => Array.from({ length: 7 }, (_, i) => addDays(day, i + 1 - weekdayOf(day)));
/** A date as the app writes it itself. A link can carry anything. */
export const isDay = (text: string | undefined): text is string => {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = Date.parse(`${text}T12:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(text);
};
