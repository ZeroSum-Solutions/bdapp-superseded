import { bookingOutcomeLabel, calendarName, canMarkOutcome, CANCEL_REASON_MAX, formatDay, formatRange } from "@zs/client";
import type { BookingDetail } from "@zs/contracts";
import { router, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { useCan, useHere, useNow, useZone } from "../../../data/app";
import { changeMessage, useBooking, useChange, useResources } from "../../../data/calendar";
import { noCustomer as noRecord } from "../../../lib/customers";
import { customerOf, CustomerPicker, StateBadge, ZoneNote } from "../../../ui/calendar";
import { Avatar, Btn, Card, Empty, ErrorNote, Field, Loading, Screen, Toggle, Tray, Txt } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

export default function Booking() {
  const { id } = useLocalSearchParams<{ id: string }>(), read = useBooking(id), resources = useResources(), { zone: business } = useZone(), top = useHeaderHeight();
  if (read.isError && noRecord(read.error)) {
    return <Screen dock={false}><Tray><Empty title="We could not find that appointment">The link may be wrong, or this account cannot open the calendar.</Empty></Tray></Screen>;
  }
  // The times are the calendar's own, so they wait for it.
  if (!read.data || resources.isPending) {
    return (
      <Screen dock={false}><Tray>
        {read.isError ? <ErrorNote error={read.error} retry={() => void read.refetch()} /> : <Card><Loading label="Loading appointment" rows={4} /></Card>}
      </Tray></Screen>
    );
  }
  const b = read.data, resource = resources.data?.find((r) => r.id === b.resourceId), zone = resource?.timeZone ?? business;
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={top}>
      <Screen dock={false} testID="booking" refresh={() => Promise.all([read.refetch(), resources.refetch()])}>
        <View style={{ gap: SPACE[2], alignItems: "flex-start" }}>
          <Txt type="page-title" accessibilityRole="header">{formatDay(b.startsAt, zone, "long")}</Txt>
          <Txt type="card-title" style={{ fontVariant: ["tabular-nums"] }}>{formatRange(b.startsAt, b.endsAt, zone)}</Txt>
          <Txt tone="muted">{[resource ? calendarName(resource) : null, b.source === "website" ? "booked on your website" : null].filter(Boolean).join(", ")}</Txt>
          <StateBadge booking={b} />
          <ZoneNote zone={zone} />
        </View>
        {read.isError ? <ErrorNote error={read.error} retry={() => void read.refetch()} /> : null}
        <Parts key={b.id} booking={b} zone={zone} />
      </Screen>
    </KeyboardAvoidingView>
  );
}

function Parts({ booking: b, zone }: { booking: BookingDetail; zone: string }) {
  const now = useNow(), here = useHere(), canLink = useCan("customers"), change = useChange(b, zone, here), [open, setOpen] = useState<"customer" | "cancel" | null>(null);
  const busy = change.isPending, doing = change.variables?.kind, name = customerOf(b), contactId = b.customer?.contactId ?? null, live = b.status === "confirmed";
  const note = (kind: typeof doing) => change.isError && doing === kind ? <ErrorNote error={change.error} message={changeMessage(change.variables, change.error)} /> : null;
  const turn = (to: typeof open) => { if (change.isError) change.reset(); setOpen(to); };
  return (
    <>
      <Tray title="Customer">
        <Card style={{ gap: SPACE[3] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE[3] }}>
            {name ? <Avatar name={name} /> : null}
            <Txt type="ui" weight={name ? 700 : 400} tone={name ? "fg" : "muted"} style={{ flex: 1 }}>{name ?? "No customer yet."}</Txt>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
            {contactId && canLink ? <Btn variant="secondary" label="Open record" onPress={() => router.push({ pathname: "/customer/[id]", params: { id: contactId } })} /> : null}
            {live && canLink && b.source !== "website" ? <>
              <Btn variant="secondary" disabled={busy} label={open === "customer" ? "Keep as it is" : name ? "Change" : "Choose a customer"} onPress={() => turn(open === "customer" ? null : "customer")} />
              {name && open !== "customer" ? <Btn variant="ghost" busy={busy && doing === "customer"} busyLabel="Removing" disabled={busy} label="Remove" onPress={() => change.mutate({ kind: "customer", customer: null })} /> : null}
            </> : null}
          </View>
          {note("customer")}
        </Card>
        {open === "customer" ? <CustomerPicker off={busy} onPick={(customer) => change.mutate({ kind: "customer", customer }, { onSuccess: () => setOpen(null) })} /> : null}
      </Tray>
      {canMarkOutcome(b, now) ? (
        <Tray title="How did it go?">
          <Card style={{ gap: SPACE[3] }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
              {(["completed", "no_show"] as const).map((outcome) => (
                <Btn key={outcome} variant={b.outcome === outcome ? "primary" : "secondary"} selected={b.outcome === outcome} label={bookingOutcomeLabel(outcome)} busyLabel="Saving"
                  busy={busy && change.variables?.kind === "mark" && change.variables.outcome === outcome} disabled={busy}
                  onPress={() => { if (b.outcome !== outcome) change.mutate({ kind: "mark", outcome }); }} style={{ flexGrow: 1 }} />
              ))}
            </View>
            {note("mark")}
          </Card>
        </Tray>
      ) : null}
      {live && Date.parse(b.endsAt) > now ? open === "cancel"
        ? <Cancel name={name} linked={contactId !== null} busy={busy} onKeep={() => turn(null)} onCancel={(request) => change.mutate({ kind: "cancel", request }, { onSuccess: () => setOpen(null) })}>{note("cancel")}</Cancel>
        : <Btn variant="danger" disabled={busy} label="Cancel this booking" onPress={() => turn("cancel")} /> : null}
      {b.status === "cancelled" ? (
        <Tray title="Cancelled"><Card><Txt>{b.cancellationReason ?? "No reason was written down."}</Txt></Card></Tray>
      ) : null}
    </>
  );
}

function Cancel({ name, linked, busy, onKeep, onCancel, children }: {
  name: string | null; linked: boolean; busy: boolean; onKeep: () => void; onCancel: (request: { reason: string | null; notifyCustomer: boolean }) => void; children: React.ReactNode;
}) {
  const [reason, setReason] = useState(""), [notify, setNotify] = useState(true), text = reason.trim();
  return (
    <Tray title="Cancel this booking?">
      <Card style={{ gap: SPACE[4] }}>
        <Txt tone="muted">The time opens up again for new bookings.</Txt>
        {linked ? <Toggle label={`Email ${name ?? "the customer"} that it is cancelled`} value={notify} onChange={setNotify} off={busy} />
          : <Txt tone="muted">No customer is linked to this booking, so no email will be sent.</Txt>}
        <Field label="Reason" placeholder="Optional" help="Your team sees it, the customer does not." value={reason} onChangeText={setReason} editable={!busy} maxLength={CANCEL_REASON_MAX} />
        {children}
        <View style={{ gap: SPACE[2] }}>
          <Btn variant="danger" label="Cancel booking" busyLabel="Cancelling" busy={busy} onPress={() => onCancel({ reason: text || null, notifyCustomer: notify })} />
          <Btn variant="ghost" label="Keep booking" disabled={busy} onPress={onKeep} />
        </View>
      </Card>
    </Tray>
  );
}
