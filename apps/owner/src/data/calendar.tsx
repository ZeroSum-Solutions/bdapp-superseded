import { bookingOutcomeMessage, cancelBookingMessage, cancelledToast, customerChangeMessage, isSlotTaken, messageOf, atTime, outcomeToast, zonedDateKey } from "@zs/client";
import type { BookingDetail, BookingOutcome, ResourceSummary } from "@zs/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { bookedText, bookTime, type CancelRequest, type Picked } from "../lib/calendar";
import { once } from "../lib/once";
import { useToast } from "../ui/toast";
import { useApp } from "./app";

type Of = Pick<ResourceSummary, "id" | "timeZone">;
export function useResources() {
  const { calendar } = useApp().api;
  return useQuery({ queryKey: ["resources"], queryFn: ({ signal }) => calendar.resources({ signal }) });
}
export function useBooked(resource: Of, day: string) {
  const { calendar } = useApp().api;
  return useQuery({ queryKey: ["bookings", resource.id, day, resource.timeZone], queryFn: ({ signal }) => calendar.booked(resource, day, { signal }) });
}
/** A day that is over has no open times, so nothing is asked for it. */
export function useOpenTimes(resource: Of, day: string, today: string) {
  const { calendar } = useApp().api;
  return useQuery({ queryKey: ["slots", resource.id, day, resource.timeZone], queryFn: ({ signal }) => calendar.open(resource, day, { signal }), enabled: day >= today });
}
export function useBooking(id: string) {
  const { calendar } = useApp().api;
  return useQuery({ queryKey: ["booking", id], queryFn: ({ signal }) => calendar.one(id, { signal }) });
}
/** Everything that shows an appointment is read again, never written from an answer: a replayed one can be old. */
const readAgain = (client: QueryClient) => {
  for (const key of ["bookings", "slots", "booking", "customerAppointments", "results", "briefing", "threads", "thread"]) void client.invalidateQueries({ queryKey: [key] });
};

export interface NewBooking { resource: Of; startsAt: string; customer: Picked | null }
/** `here`: the member is still at the form, which then shows a failure itself. */
export function useBook(here: () => boolean) {
  const { api, intents } = useApp(), client = useQueryClient(), toast = useToast();
  return useMutation({
    mutationFn: ({ resource, startsAt, customer }: NewBooking) => bookTime(api.calendar, intents, { resourceId: resource.id, startsAt }, customer),
    onSuccess: (booked, { resource }) => { readAgain(client); toast(bookedText(booked, resource.timeZone)); },
    onError: (error, { resource, startsAt }) => {
      // Also after a lost answer: the time can be taken by this very booking.
      readAgain(client);
      if (!here()) toast(isSlotTaken(error) ? `${atTime(startsAt, resource.timeZone)} was just taken. Nothing was booked.` : `We could not confirm the booking for ${atTime(startsAt, resource.timeZone)}. ${messageOf(error)}`);
    },
  });
}

export type Change = { kind: "mark"; outcome: BookingOutcome } | { kind: "cancel"; request: CancelRequest } | { kind: "customer"; customer: Picked | null };
export const changeMessage = (change: Change, error: unknown) =>
  (change.kind === "mark" ? bookingOutcomeMessage : change.kind === "cancel" ? cancelBookingMessage : customerChangeMessage)(error);
/** One change at a time to one appointment. Its answer is said also to a member who left the page. */
export function useChange(booking: BookingDetail, zone: string, here: () => boolean) {
  const { api: { calendar }, intents } = useApp(), client = useQueryClient(), toast = useToast();
  const { id, customerRevision: expectedRevision } = booking, at = atTime(booking.startsAt, zone);
  return useMutation({
    mutationFn: async (change: Change): Promise<string> => {
      const step = { kind: "booking_change", id, change, ...(change.kind === "customer" ? { expectedRevision } : {}) };
      if (change.kind === "mark") {
        const done = await once(intents, step, (o) => calendar.mark(id, change.outcome, o));
        return outcomeToast(at, done.outcome, done.changed);
      }
      if (change.kind === "cancel") return cancelledToast(at, booking.customer?.name ?? null, (await once(intents, step, (o) => calendar.cancel(id, change.request, o))).customerNotice);
      const { customer } = change;
      await once(intents, step, (o) => customer ? calendar.link(id, customer.id, expectedRevision, o) : calendar.unlink(id, expectedRevision, o));
      return customer ? `${customer.name} is now the customer of ${at}.` : `Removed the customer from ${at}.`;
    },
    onSuccess: (said) => toast(said),
    onError: (error, change) => { if (!here()) toast(`${at} was not changed as far as we know. ${changeMessage(change, error) ?? messageOf(error)}`); },
    onSettled: () => readAgain(client),
  });
}
export const dayIn = (zone: string, now: number) => zonedDateKey(now, zone);
