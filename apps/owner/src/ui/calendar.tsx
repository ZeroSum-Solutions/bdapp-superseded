import { addDays, bookingOutcomeLabel, contactName, formatDateKey, formatRange, formatTime, isApiError, weekdayOf } from "@zs/client";
import type { BookingSummary, SlotsResponse } from "@zs/contracts";
import { CaretLeftIcon, CaretRightIcon, type Icon } from "phosphor-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";
import { phoneZone } from "../data/app";
import { useCustomers, useSettled } from "../data/customers";
import { weekOf, type Picked } from "../lib/calendar";
import { onePerCustomer } from "../lib/customers";
import { CustomerRow } from "./customer-row";
import { Badge, Card, ErrorNote, Field, Loading, Txt, useTheme } from "./kit";
import { RADIUS, SPACE, SPRING, TOUCH } from "./theme";

function Step({ label, off = false, go, Glyph }: { label: string; off?: boolean; go: () => void; Glyph: Icon }) {
  const { c } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: off }} disabled={off} onPress={go}
      style={({ pressed }) => ({ width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center", opacity: off ? 0.35 : pressed ? 0.6 : 1 })}>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"><Glyph size={20} weight="bold" color={c.fg} /></View>
    </Pressable>
  );
}
/** The week of the chosen day, on which a lit pill slides to it. `from`: no day before it can be chosen. */
export function WeekStrip({ day, today, from, onDay }: { day: string; today: string; from?: string; onDay: (day: string) => void }) {
  const { c, shadow } = useTheme(), still = useReducedMotion(), [width, setWidth] = useState(0), x = useSharedValue(0);
  const days = weekOf(day), item = width / 7, index = weekdayOf(day) - 1, early = from !== undefined && days[0]! <= from;
  useEffect(() => { if (width > 0) x.value = still ? index * item : withSpring(index * item, SPRING.slide); }, [index, item, still, width, x]);
  const lit = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const back = () => { const to = addDays(day, -7); onDay(from && to < from ? from : to); };
  return (
    <View style={{ backgroundColor: c.tray, borderRadius: RADIUS.tray, padding: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Step label="Previous week" off={early} go={back} Glyph={CaretLeftIcon} />
        <Txt type="card-title" accessibilityRole="header" accessibilityLiveRegion="polite" style={{ flex: 1, textAlign: "center" }}>{day === today ? `Today, ${formatDateKey(day).replace(/^\w+, /, "")}` : formatDateKey(day)}</Txt>
        {day === today ? null : (
          <Pressable accessibilityRole="button" accessibilityLabel="Back to today" onPress={() => onDay(today)} style={({ pressed }) => ({ minHeight: TOUCH, justifyContent: "center", paddingHorizontal: SPACE[2], opacity: pressed ? 0.6 : 1 })}>
            <Txt type="ui" weight={700} tone="accent-ink" maxFontSizeMultiplier={1.5}>Today</Txt>
          </Pressable>
        )}
        <Step label="Next week" go={() => onDay(addDays(day, 7))} Glyph={CaretRightIcon} />
      </View>
      <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flexDirection: "row" }}>
        {width > 0 ? <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: 0, bottom: 0, width: item, borderRadius: RADIUS.lg, backgroundColor: c.surface, boxShadow: shadow.card }, lit]} /> : null}
        {days.map((d) => {
          const on = d === day, off = from !== undefined && d < from, tone = on ? "accent-ink" : d === today ? "fg" : "fg-2";
          return (
            <Pressable key={d} accessibilityRole="button" accessibilityLabel={`${d === today ? "Today, " : ""}${formatDateKey(d, "long")}`} accessibilityState={{ selected: on, disabled: off }}
              accessibilityShowsLargeContentViewer accessibilityLargeContentTitle={formatDateKey(d)} disabled={off} onPress={() => onDay(d)}
              style={{ flex: 1, minHeight: 58, alignItems: "center", justifyContent: "center", opacity: off ? 0.35 : 1 }}>
              <Txt type="meta" weight={d === today ? 800 : 600} tone={on ? "accent-ink" : "muted"} maxFontSizeMultiplier={1.2} numberOfLines={1}>{formatDateKey(d).slice(0, 3)}</Txt>
              <Txt type="card-title" tone={tone} maxFontSizeMultiplier={1.2} style={{ fontVariant: ["tabular-nums"] }}>{String(Number(d.slice(8)))}</Txt>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function Chip({ label, spoken, on, off = false, onPress, wide = false }: { label: string; spoken?: string; on?: boolean; off?: boolean; onPress: () => void; wide?: boolean }) {
  const { c, shadow } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={spoken ?? label} accessibilityState={{ disabled: off, ...(on === undefined ? {} : { selected: on }) }} disabled={off} onPress={onPress}
      style={({ pressed }) => ({
        minHeight: TOUCH, ...(wide ? {} : { flexBasis: "30%", flexGrow: 1 }), paddingHorizontal: wide ? SPACE[4] : SPACE[2], paddingVertical: SPACE[2], alignItems: "center", justifyContent: "center",
        borderRadius: RADIUS.pill, backgroundColor: on ? c["accent-tint"] : c.surface, opacity: off ? 0.5 : pressed ? 0.7 : 1, boxShadow: on ? `inset 0 0 0 2px ${c.accent}` : shadow.card,
      })}>
      <Txt type="ui" weight={700} tone={on ? "accent-ink" : "fg"} style={{ fontVariant: ["tabular-nums"], textAlign: "center" }}>{label}</Txt>
    </Pressable>
  );
}
export function OpenTimes({ slots, zone, chosen, off = false, onTime }: { slots: SlotsResponse["slots"]; zone: string; chosen?: string | null; off?: boolean; onTime: (startsAt: string) => void }) {
  if (slots.length === 0) return <Card><Txt tone="muted">No open times this day.</Txt></Card>;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {slots.map(({ startsAt }) => { const time = formatTime(startsAt, zone); return <Chip key={startsAt} label={time} off={off} {...(chosen === undefined ? { spoken: `Book ${time}` } : { on: chosen === startsAt })} onPress={() => onTime(startsAt)} />; })}
      {/* A short last row keeps the width of the others. */}
      {Array.from({ length: (3 - slots.length % 3) % 3 }, (_, i) => <View key={i} style={{ flexBasis: "30%", flexGrow: 1 }} />)}
    </View>
  );
}

/** Days and times are the calendar's (OA-15), so it says so on a phone that is somewhere else. */
export function ZoneNote({ zone }: { zone: string }) {
  if (zone === phoneZone()) return null;
  return <Txt type="meta" tone="muted">Times are in {zone.split("/").at(-1)!.replaceAll("_", " ")} time, not this phone’s.</Txt>;
}
export const StateBadge = ({ booking: b }: { booking: Pick<BookingSummary, "status" | "outcome"> }) =>
  b.status === "cancelled" ? <Badge tone="danger">Cancelled</Badge>
    : b.outcome ? <Badge tone={b.outcome === "completed" ? "success" : "warn"}>{bookingOutcomeLabel(b.outcome)}</Badge> : null;
export const customerOf = (b: Pick<BookingSummary, "customer">) => b.customer ? b.customer.name ?? "Unnamed customer" : null;
export function BookingRow({ booking: b, zone, onPress }: { booking: BookingSummary; zone: string; onPress: () => void }) {
  const name = customerOf(b), time = formatRange(b.startsAt, b.endsAt, zone), note = [name ?? "No customer yet", b.source === "website" ? "Booked on your website" : null].filter(Boolean).join(", ");
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={[time, note, b.outcome ? bookingOutcomeLabel(b.outcome) : null].filter(Boolean).join(", ")} onPress={onPress} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      <Card style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE[2] }}>
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: "55%" }}>
          <Txt type="ui" weight={700} style={{ fontVariant: ["tabular-nums"] }}>{time}</Txt>
          <Txt type="ui" weight={400} tone="muted">{note}</Txt>
        </View>
        <StateBadge booking={b} />
      </Card>
    </Pressable>
  );
}

const SHOWN = 6;
/** Finds one customer. Only for a member with the `customers` permission. */
export function CustomerPicker({ onPick, off = false }: { onPick: (customer: Picked) => void; off?: boolean }) {
  const [typed, setTyped] = useState(""), search = useSettled(typed.trim()), list = useCustomers(search);
  const denied = isApiError(list.error, "forbidden"), found = denied ? [] : onePerCustomer(list.data?.pages.flatMap((p) => p.items) ?? []);
  return (
    <View style={{ gap: 6 }}>
      <Field quiet label="Search customers" placeholder="Search name, email or phone" value={typed} onChangeText={setTyped} maxLength={200} editable={!off}
        autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="search" clearButtonMode="while-editing" />
      {list.isError ? <ErrorNote error={list.error} retry={denied ? undefined : () => void list.refetch()} /> : null}
      {list.isPending ? <Card><Loading label="Loading customers" rows={2} /></Card>
        : found.length === 0 ? list.isError ? null : <Card><Txt tone="muted">{search ? "No customers match." : "No customers yet."}</Txt></Card>
        : found.slice(0, SHOWN).map((c) => <CustomerRow key={c.id} customer={c} onPress={() => { if (!off) onPick({ id: c.id, name: contactName(c) }); }} />)}
      {found.length > SHOWN || list.hasNextPage ? <Txt type="meta" tone="muted" style={{ paddingHorizontal: SPACE[3], paddingVertical: SPACE[1] }}>There are more. Search to find the right one.</Txt> : null}
    </View>
  );
}
