import { zonedParts } from "@zs/client";
import { BRIEFING_QUIET, type BriefingTarget } from "@zs/contracts";
import { router } from "expo-router";
import { ArrowRightIcon, ArrowSquareOutIcon } from "phosphor-react-native";
import { Fragment } from "react";
import { Linking, Pressable, View } from "react-native";
import { DASHBOARD_URL } from "../../../config";
import { useAlerts, useBriefing, useCan, useMe, useNow, useResults, useZone } from "../../../data/app";
import { useSession } from "../../../data/session";
import { Btn, Card, Divider, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt, useTheme, when } from "../../../ui/kit";
import { Results } from "../../../ui/results";
import { SPACE, TOUCH } from "../../../ui/theme";

/** What this app has a screen for. Everything else opens the dashboard on the web, and its arrow says so. */
const HERE: Partial<Record<BriefingTarget, "/approvals" | "/inbox">> = { approvals: "/approvals", inbox: "/inbox" };
function Line({ text, target }: { text: string; target: BriefingTarget }) {
  const { c } = useTheme(), here = HERE[target], Arrow = here ? ArrowRightIcon : ArrowSquareOutIcon;
  return (
    <Pressable accessibilityRole={here ? "button" : "link"} accessibilityLabel={text} accessibilityHint={here ? undefined : "Opens the dashboard on the web"}
      onPress={() => here ? router.navigate(here) : void Linking.openURL(`${DASHBOARD_URL}/${target}`)}
      style={({ pressed }) => ({ minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: SPACE[3], paddingVertical: SPACE[2], opacity: pressed ? 0.6 : 1 })}>
      <Txt weight={700} style={{ flex: 1, fontVariant: ["tabular-nums"] }}>{text}</Txt><View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"><Arrow size={18} color={c.muted} /></View>
    </Pressable>
  );
}

export default function Home() {
  const me = useMe(), { zone } = useZone(), now = useNow(), briefing = useBriefing(), { data } = briefing;
  const seesResults = useCan("reports"), results = useResults(seesResults);
  const { unsaved } = useSession(), alerts = useAlerts(), silent = alerts?.offered && alerts.state !== "on";
  const hour = Math.floor(zonedParts(now, zone).minute / 60);
  return (
    <Screen testID="home" refresh={() => Promise.all([briefing.refetch(), me.refetch(), ...(seesResults ? [results.refetch()] : [])])}>
      <Title>{hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening."}</Title>
      {unsaved ? <Notice tone="warn">This phone could not save your sign-in. You are signed in now, but the app will ask for a new code when it next starts.</Notice> : null}
      <Tray title="Your briefing">
        <Card style={{ gap: SPACE[1] }}>
          {briefing.isError ? <ErrorNote error={briefing.error} retry={() => void briefing.refetch()} /> : null}
          {data ? (
            <>
              {data.lines.map((l, i) => <Fragment key={l.kind}>{i > 0 ? <Divider /> : null}<Line {...l} /></Fragment>)}
              {data.lines.length > 0 ? null : data.setup ? <Line {...data.setup} /> : <Txt>{BRIEFING_QUIET}</Txt>}
              {data.setup ? null : <Txt type="meta" tone="muted" style={{ marginTop: SPACE[2] }}>New leads and agent work since {when(data.since, data.zone)}.</Txt>}
            </>
          ) : briefing.isError ? null : <Loading label="Loading your briefing" />}
        </Card>
      </Tray>
      {silent ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: SPACE[3] }}>
          <Txt tone="muted">{alerts.state === "other" ? "Alerts are off for you on this phone." : "Alerts are off on this phone."}</Txt>
          <Btn variant="ghost" label={alerts.state === "blocked" ? "See why" : "Turn on alerts"} onPress={() => router.navigate("/account")} style={{ paddingHorizontal: 0 }} />
        </View>
      ) : null}
      {seesResults ? <Results read={results} /> : null}
    </Screen>
  );
}
