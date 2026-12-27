import { formatDay, formatMinor, formatNumber, weekChange } from "@zs/client";
import type { HomeResults } from "@zs/contracts";
import type { UseQueryResult } from "@tanstack/react-query";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Card, ErrorNote, Loading, Tray, Txt, useTheme } from "./kit";
import { RADIUS, SPACE } from "./theme";

interface Compare { thisWeek: number; lastWeek: number }
const changeText = ({ thisWeek, lastWeek }: Compare) => {
  const change = weekChange(thisWeek, lastWeek);
  return change === null ? "None in the same span last week" : change === 0 ? "Same as last week" : `${change > 0 ? "Up" : "Down"} ${formatNumber(Math.abs(change))}% on last week`;
};
function Tile({ label, compare, format, foot, style }: { label: string; compare: Compare; format: (v: number) => string; foot?: string; style?: StyleProp<ViewStyle> }) {
  const { c } = useTheme(), max = Math.max(compare.thisWeek, compare.lastWeek, 1);
  const bars = [["This week", compare.thisWeek, c.primary], ["Same time last week", compare.lastWeek, c["border-strong"]]] as const;
  return (
    <Card style={[{ gap: SPACE[3] }, style]}>
      <View style={{ gap: 6 }}>
        <Txt type="ui" weight={700} tone="muted">{label}</Txt>
        <Txt type="kpi-value" adjustsFontSizeToFit numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>{format(compare.thisWeek)}</Txt>
        <Txt type="meta" tone="muted">{changeText(compare)}</Txt>
      </View>
      {bars.map(([name, value, color]) => (
        <View key={name} accessible accessibilityLabel={`${name}: ${format(value)}`} style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: SPACE[2] }}>
            <Txt type="meta" tone="meta" style={{ flexShrink: 1 }}>{name}</Txt><Txt type="meta" tone="fg-2" style={{ fontVariant: ["tabular-nums"] }}>{format(value)}</Txt>
          </View>
          <View style={{ height: 6, borderRadius: RADIUS.pill, backgroundColor: c.tray, overflow: "hidden" }}>
            <View style={{ height: 6, borderRadius: RADIUS.pill, width: `${(value / max) * 100}%`, backgroundColor: color }} />
          </View>
        </View>
      ))}
      {foot ? <Txt type="meta" tone="meta">{foot}</Txt> : null}
    </Card>
  );
}

function Revenue({ data: { revenue, wonDeals: won } }: { data: HomeResults }) {
  if (revenue.length === 0) {
    const none = won.thisWeek + won.lastWeek === 0;
    return (
      <Card style={{ gap: SPACE[1] }}>
        <Txt type="ui" weight={700} tone="muted">Revenue this week</Txt>
        <Txt weight={700}>{none ? "No deals won yet this week" : "Won deals have no value yet"}</Txt>
        <Txt type="ui" weight={400} tone="muted">{none ? "Revenue shows here once a deal with a value moves to a won stage."
          : `${formatNumber(won.thisWeek)} won this week and ${formatNumber(won.lastWeek)} last week. Add a value on the pipeline board to count them.`}</Txt>
      </Card>
    );
  }
  return revenue.map((r, i) => (
    <Tile key={r.currency} label={i === 0 ? "Revenue this week" : `Revenue in ${r.currency}`} compare={r} format={(v) => formatMinor(v, r.currency)}
      {...(i === 0 ? { foot: `${formatNumber(won.thisWeek)} won this week, ${formatNumber(won.lastWeek)} last week.` } : {})} />
  ));
}

export function ResultTiles({ data }: { data: HomeResults }) {
  const half = { flexGrow: 1, flexBasis: 150 } as const;
  return (
    <>
      <Txt type="meta" tone="muted" style={{ paddingHorizontal: 14, paddingBottom: 6 }}>Since {formatDay(data.thisWeek.from, data.zone)}, compared with the same time last week</Txt>
      <Revenue data={data} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Tile style={half} label="New leads" compare={data.leads} format={formatNumber} />
        <Tile style={half} label="Bookings" compare={data.bookings} format={formatNumber} />
      </View>
    </>
  );
}
export function Results({ read }: { read: UseQueryResult<HomeResults> }) {
  const { data } = read;
  return (
    <Tray title="Results">
      {read.isError ? <ErrorNote error={read.error} retry={() => void read.refetch()} /> : null}
      {data ? <ResultTiles data={data} /> : read.isError ? null : <Card><Loading label="Loading results" /></Card>}
    </Tray>
  );
}
