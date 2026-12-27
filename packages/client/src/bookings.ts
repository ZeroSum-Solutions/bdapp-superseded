/** What a client says about an appointment, and what it offers to do with it. */
import type { BookingOutcome, BookingSummary, CancelBookingResult, ResourceSummary } from "@zs/contracts";
import { isApiError, isConflict, isStaleRevision } from "./errors.js";
import { formatDay, formatTime } from "./time.js";

type Named = Pick<ResourceSummary, "name">;
export const atTime = (iso: string, zone: string) => `${formatDay(iso, zone)} at ${formatTime(iso, zone)}`;
export const resourceLabel = (r: Named) => r.name?.trim().replace(/\s+appointments?$/i, "") || "Calendar";
export const calendarName = (r: Named) => r.name?.trim() || "Unnamed calendar";
export function bookingTitle(
  booking: { title?: string | null; source?: string | null }, resource: Named | null | undefined,
): { text: string; fromService: boolean } {
  const own = booking.title?.trim();
  if (own) return { text: own, fromService: false };
  const service = resource?.name?.trim();
  if (service) return { text: service.replace(/\bappointments$/i, (word) => word.slice(0, -1)), fromService: true };
  return { text: booking.source === "website" ? "Website booking" : "Appointment", fromService: false };
}
/** A day before today has no open times, so a new booking starts looking from today. */
export const firstBookableDay = (dateKey: string, today: string): string => (dateKey < today ? today : dateKey);

export const bookingOutcomeLabel = (o: BookingOutcome): string => (o === "completed" ? "Completed" : "No-show");
export const canMarkOutcome = (b: Pick<BookingSummary, "status" | "startsAt">, now: number): boolean =>
  b.status === "confirmed" && Date.parse(b.startsAt) <= now;
export const bookingOutcomeMessage = (error: unknown): string | undefined =>
  isConflict(error, "booking_not_started") ? "This appointment has not started yet, so it cannot be marked."
    : isConflict(error, "booking_cancelled") ? "This booking was cancelled, so it has no outcome."
    : isApiError(error, "not_found") ? "That booking is no longer on file." : undefined;
export const outcomeToast = (at: string, outcome: BookingOutcome, changed: boolean): string =>
  !changed ? `${at} was already marked ${bookingOutcomeLabel(outcome).toLowerCase()}.`
    : outcome === "completed" ? `Marked ${at} completed. A review request can follow.`
    : `Marked ${at} as a no-show. A review request that has not gone out yet will not be sent.`;

export const CANCEL_REASON_MAX = 500;
const CANCEL_MSG: Record<string, (at: string, who: string) => string> = {
  queued: (at, who) => `Cancelled ${at}. An email to ${who} is queued.`, off: (at) => `Cancelled ${at}. No email was sent.`,
  no_email: (at, who) => `Cancelled ${at}. ${who} has no email on file, so nothing was sent.`,
  already_cancelled: (at) => `${at} was already cancelled.`,
};
export const cancelBookingMessage = (error: unknown): string | undefined =>
  isConflict(error, "booking_over") ? "This appointment is already over, so it cannot be cancelled."
    : isApiError(error, "not_found") ? "That booking is no longer on file." : undefined;
export const cancelledToast = (at: string, name: string | null, notice: CancelBookingResult["customerNotice"]) =>
  CANCEL_MSG[notice]?.(at, name ?? "The customer") ?? `Cancelled ${at}.`;

export const customerChangeMessage = (error: unknown): string | undefined =>
  isStaleRevision(error) ? "This booking's customer changed since you opened it. The latest is shown. Try again."
    : isConflict(error, "intake_booking") ? "A website booking takes its customer from the website request."
    : isApiError(error, "not_found") ? "That booking or customer is no longer on file." : undefined;
