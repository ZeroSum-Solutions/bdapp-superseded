import { calendarName, firstBookableDay, isApiError, resourceLabel } from "@zs/client";
import type { ResourceSummary } from "@zs/contracts";
import { router } from "expo-router";
import { PlusIcon } from "phosphor-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useNow } from "../../../data/app";
import { dayIn, useBooked, useOpenTimes, useResources } from "../../../data/calendar";
import { BookingRow, Chip, OpenTimes, WeekStrip, ZoneNote } from "../../../ui/calendar";
import { Btn, Card, Empty, ErrorNote, Loading, Screen, Title, Tray, Txt, useTheme } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

const Head = () => <View style={{ gap: SPACE[2] }}><Title>Calendar</Title><Txt tone="muted">Your appointments and open times.</Txt></View>;

export default function CalendarTab() {
  const read = useResources(), [picked, setPicked] = useState<string | null>(null), [day, setDay] = useState<string | null>(null);
  const denied = isApiError(read.error, "forbidden"), resources = denied ? [] : read.data ?? [], resource = resources.find((r) => r.id === picked) ?? resources[0];
  if (resource) return <Day resource={resource} resources={resources} onResource={setPicked} picked={day} onDay={setDay} again={read.refetch} />;
  return (
    <Screen testID="calendar" refresh={() => read.refetch()}>
      <Head />
      <Tray>
        {read.isError ? <ErrorNote error={read.error} retry={denied ? undefined : () => void read.refetch()} />
          : read.isPending ? <Card><Loading label="Loading calendar" rows={4} /></Card>
          : <Empty title="No calendars yet">Add your first calendar and its hours on the web. Its appointments then show here.</Empty>}
      </Tray>
    </Screen>
  );
}

/** `picked`: null is today, also after midnight. */
function Day({ resource, resources, onResource, picked, onDay, again }: {
  resource: ResourceSummary; resources: ResourceSummary[]; onResource: (id: string) => void; picked: string | null; onDay: (day: string | null) => void; again: () => Promise<unknown>;
}) {
  const { c } = useTheme(), zone = resource.timeZone, today = dayIn(zone, useNow()), day = picked ?? today, past = day < today;
  const booked = useBooked(resource, day), open = useOpenTimes(resource, day, today);
  // Someone who may no longer see the calendar does not keep what was loaded before.
  const denied = isApiError(booked.error, "forbidden") || isApiError(open.error, "forbidden"), rows = denied ? undefined : booked.data;
  const book = (at?: string) => router.push({ pathname: "/booking/new", params: { calendar: resource.id, day: firstBookableDay(day, today), ...(at ? { at } : {}) } });
  return (
    <Screen testID="calendar" refresh={() => Promise.all([again(), booked.refetch(), ...(past ? [] : [open.refetch()])])}>
      <Head />
      {denied ? null : <Btn label="Book an appointment" icon={<PlusIcon size={18} weight="bold" color={c["primary-on"]} />} onPress={() => book()} />}
      <View style={{ gap: SPACE[3] }}>
        {resources.length > 1 ? (
          <View accessibilityLabel="Calendars" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {resources.map((r) => <Chip key={r.id} wide label={resourceLabel(r)} spoken={calendarName(r)} on={r.id === resource.id} onPress={() => onResource(r.id)} />)}
          </View>
        ) : null}
        <WeekStrip day={day} today={today} onDay={(d) => onDay(d === today ? null : d)} />
        <ZoneNote zone={zone} />
      </View>
      <Tray title="Booked">
        {booked.isError ? <ErrorNote error={booked.error} retry={denied ? undefined : () => void booked.refetch()} /> : null}
        {booked.isPending ? <Card><Loading label="Loading appointments" rows={3} /></Card> : rows?.items.length
          ? rows.items.map((b) => <BookingRow key={b.id} booking={b} zone={zone} onPress={() => router.push({ pathname: "/booking/[id]", params: { id: b.id } })} />)
          : rows ? <Card><Txt tone="muted">{past ? "Nothing was booked." : "Nothing booked yet."}</Txt></Card> : null}
        {rows?.more ? <Txt type="meta" tone="muted" style={{ paddingHorizontal: SPACE[3], paddingVertical: SPACE[2] }}>These are the first {rows.items.length} of this day. The rest are on the web.</Txt> : null}
      </Tray>
      {past || denied ? null : (
        <Tray title="Open times">
          {open.isError ? <ErrorNote error={open.error} retry={() => void open.refetch()} /> : null}
          {open.isPending ? <Card><Loading label="Loading open times" rows={2} /></Card> : open.data ? <OpenTimes slots={open.data} zone={zone} onTime={book} /> : null}
        </Tray>
      )}
    </Screen>
  );
}
