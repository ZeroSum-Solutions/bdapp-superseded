"use client";

import { atTime, bookingOutcomeLabel, bookingOutcomeMessage, outcomeToast } from "@zs/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/states";
import { type BookingOutcome, type BookingView } from "@/lib/api";
import { refreshBookingCustomer } from "@/lib/queries";
import { formatTime } from "@/lib/time";
import { useEnv, useIntentMutation } from "../customers/shared";

const OUTCOMES: readonly { value: BookingOutcome; label: string }[] = [
  { value: "completed", label: "Completed" }, { value: "no_show", label: "No-show" },
];
export const OutcomeBadge = ({ booking }: { booking: BookingView }) => !booking.outcome ? null : (
  <Badge tone={booking.outcome === "completed" ? "success" : "warn"} data-testid="outcome-badge" data-outcome={booking.outcome}>
    {bookingOutcomeLabel(booking.outcome)}</Badge>
);

/** Mark a started appointment Completed or No-show (B-37..B-43). */
export function BookingOutcomeControl({ booking, zone }: { booking: BookingView; zone: string }) {
  const { api, qc, keys, toast } = useEnv(), at = atTime(booking.startsAt, zone);
  const mark = useIntentMutation({
    fn: (a: { bookingId: string; outcome: BookingOutcome }, req) => api.setBookingOutcome(a, req),
    onSuccess: async (r) => { await refreshBookingCustomer(qc, keys); toast(outcomeToast(at, r.outcome, r.changed)); },
    onError: (err) => { if (bookingOutcomeMessage(err)) void refreshBookingCustomer(qc, keys); },
  });
  return (
    <div className="mt-1" data-testid="outcome-control">
      <div role="group" aria-label={`Outcome of the appointment at ${formatTime(booking.startsAt, zone)}`}
        className="flex flex-wrap items-center gap-2">{OUTCOMES.map(({ value, label }) => {
          const active = booking.outcome === value;
          return <Button key={value} variant={active ? "primary" : "secondary"} aria-pressed={active}
            aria-busy={mark.isPending && mark.variables?.outcome === value} disabled={mark.isPending}
            onClick={() => { if (!active) mark.mutate({ bookingId: booking.id, outcome: value }); }}>{label}</Button>;
        })}</div>
      {mark.isError ? <ErrorNote error={mark.error} message={bookingOutcomeMessage(mark.error)} /> : null}
    </div>
  );
}
