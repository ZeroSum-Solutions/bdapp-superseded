import { atTime, firstBookableDay, formatTime, isApiError, isDefinitive, isSlotTaken, messageOf } from "@zs/client";
import type { ResourceSummary } from "@zs/contracts";
import { router, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { useCan, useHere, useNow } from "../../../data/app";
import { dayIn, useBook, useOpenTimes, useResources } from "../../../data/calendar";
import { isDay, type Picked } from "../../../lib/calendar";
import { CustomerPicker, OpenTimes, WeekStrip, ZoneNote } from "../../../ui/calendar";
import { Btn, Card, Empty, ErrorNote, Loading, Notice, Screen, Tray, Txt } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

export default function NewBooking() {
  const { calendar } = useLocalSearchParams<{ calendar?: string }>(), read = useResources();
  const denied = isApiError(read.error, "forbidden"), resource = denied ? undefined : read.data?.find((r) => r.id === calendar) ?? (calendar ? undefined : read.data?.[0]);
  if (resource) return <Form resource={resource} />;
  return (
    <Screen dock={false}><Tray>
      {read.isError ? <ErrorNote error={read.error} retry={denied ? undefined : () => void read.refetch()} />
        : read.isPending ? <Card><Loading label="Loading calendar" rows={4} /></Card>
        : <Empty title="We could not find that calendar">It may have been removed. Go back and choose another one.</Empty>}
    </Tray></Screen>
  );
}

function Form({ resource }: { resource: ResourceSummary }) {
  const params = useLocalSearchParams<{ day?: string; at?: string }>(), zone = resource.timeZone, today = dayIn(zone, useNow()), top = useHeaderHeight();
  const [picked, setPicked] = useState(isDay(params.day) ? params.day : today), day = firstBookableDay(picked, today);
  const [at, setAt] = useState(params.at ?? null), [customer, setCustomer] = useState<Picked | null>(null), [choosing, setChoosing] = useState(false), [times, setTimes] = useState(params.at === undefined);
  const canLink = useCan("customers"), open = useOpenTimes(resource, day, today), here = useHere(), sent = useRef(false), book = useBook(here);
  const denied = isApiError(open.error, "forbidden"), slots = denied ? undefined : open.data;
  // After a lost answer the time can be off the list because of this very booking. It then goes again with the same key.
  const unsure = book.isError && (!isDefinitive(book.error) || isApiError(book.error, "rate_limited"));
  // Any other time has to be one that the server still offers.
  const chosen = unsure || slots?.some((s) => s.startsAt === at) ? at : null, gone = at !== null && slots !== undefined && !open.isFetching && !chosen;
  const taken = isSlotTaken(book.error), busy = book.isPending;
  const choose = (change: () => void) => { if (book.isError) book.reset(); change(); };
  const submit = () => {
    if (sent.current || !chosen) return; // A second tap before the button is off.
    sent.current = true;
    book.mutate({ resource, startsAt: chosen, customer: canLink ? customer : null }, {
      onSuccess: ({ record }) => { if (here()) router.replace({ pathname: "/booking/[id]", params: { id: record.id } }); else sent.current = false; },
      onError: (error) => { sent.current = false; if (isSlotTaken(error)) setAt(null); },
    });
  };
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={top}>
      <Screen dock={false} testID="booking-new">
        <View style={{ gap: SPACE[3] }} pointerEvents={busy ? "none" : "auto"}>
          <WeekStrip day={day} today={today} from={today} onDay={(d) => choose(() => { setPicked(d); setAt(null); setTimes(true); })} />
          <ZoneNote zone={zone} />
        </View>
        <Tray title={chosen && !times ? "Time" : "Open times"}>
          {taken ? <Notice tone="warn">That time was just taken. Pick another one.</Notice> : gone ? <Notice tone="warn">That time is no longer open. Pick another one.</Notice> : null}
          {open.isError ? <ErrorNote error={open.error} retry={denied ? undefined : () => void open.refetch()} /> : null}
          {open.isPending ? <Card><Loading label="Loading open times" rows={3} /></Card>
            : chosen && !times ? (
              <Card style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: SPACE[3] }}>
                <Txt type="card-title" style={{ fontVariant: ["tabular-nums"] }}>{formatTime(chosen, zone)}</Txt>
                <Btn variant="secondary" disabled={busy} label="Change" spoken="Change the time" onPress={() => choose(() => setTimes(true))} />
              </Card>
            ) : slots ? <OpenTimes slots={slots} zone={zone} chosen={chosen} off={busy} onTime={(startsAt) => choose(() => { setAt(startsAt); setTimes(false); })} /> : null}
        </Tray>
        {canLink ? (
          <Tray title="Customer">
            {choosing ? <CustomerPicker off={busy} onPick={(c) => { setCustomer(c); setChoosing(false); }} />
              : (
                <Card style={{ gap: SPACE[3] }}>
                  <Txt tone={customer ? "fg" : "muted"} weight={customer ? 700 : 400}>{customer?.name ?? "You can add one now or later."}</Txt>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
                    <Btn variant="secondary" disabled={busy} label={customer ? "Change" : "Choose a customer"} onPress={() => setChoosing(true)} />
                    {customer ? <Btn variant="ghost" disabled={busy} label="Remove" onPress={() => setCustomer(null)} /> : null}
                  </View>
                </Card>
              )}
          </Tray>
        ) : null}
        <View style={{ gap: SPACE[3] }}>
          {book.isError && !taken ? <ErrorNote error={book.error} message={unsure ? `${messageOf(book.error)} We do not know yet if this time was booked. Try again: it is never booked twice.` : undefined} /> : null}
          <Btn label={chosen ? `Book ${atTime(chosen, zone)}` : "Pick a time to book"} busyLabel="Booking" busy={busy} disabled={!chosen} onPress={submit} />
        </View>
      </Screen>
    </KeyboardAvoidingView>
  );
}
