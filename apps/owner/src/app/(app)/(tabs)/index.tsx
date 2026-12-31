import { zonedParts } from "@zs/client";
import { router } from "expo-router";
import { View } from "react-native";
import { useAlerts, useBriefing, useCan, useCompanion, useCompanionHere, useMe, useNow, useResults, useZone } from "../../../data/app";
import { useSession } from "../../../data/session";
import { BriefingLines } from "../../../ui/briefing-lines";
import { CompanionAnswer, CompanionBox } from "../../../ui/companion";
import { Btn, Card, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { Results } from "../../../ui/results";
import { SPACE } from "../../../ui/theme";

export default function Home() {
  const { on } = useCompanionHere(), said = useCompanion(), answer = on ? said.answer : null;
  const me = useMe(), { zone } = useZone(), now = useNow(), briefing = useBriefing(answer === null), { data } = briefing;
  const seesResults = useCan("reports"), results = useResults(seesResults);
  const { unsaved } = useSession(), alerts = useAlerts(), silent = alerts?.offered && alerts.state !== "on";
  const hour = Math.floor(zonedParts(now, zone).minute / 60);
  return (
    <Screen testID="home" top={said.failed ?? answer} refresh={() => Promise.all([briefing.refetch(), me.refetch(), ...(seesResults ? [results.refetch()] : [])])}>
      <Title>{hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening."}</Title>
      {unsaved ? <Notice tone="warn">This phone could not save your sign-in. You are signed in now, but the app will ask for a new code when it next starts.</Notice> : null}
      {on ? <CompanionBox /> : null}
      {answer ? <CompanionAnswer key={said.at} answer={answer} /> : (
        <>
          <Tray title="Your briefing">
            <Card style={{ gap: SPACE[1] }}>
              {briefing.isError ? <ErrorNote error={briefing.error} retry={() => void briefing.refetch()} /> : null}
              {data ? <BriefingLines briefing={data} /> : briefing.isError ? null : <Loading label="Loading your briefing" />}
            </Card>
          </Tray>
          {silent ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: SPACE[3] }}>
              <Txt tone="muted">{alerts.state === "other" ? "Alerts are off for you on this phone." : "Alerts are off on this phone."}</Txt>
              <Btn variant="ghost" label={alerts.state === "blocked" ? "See why" : "Turn on alerts"} onPress={() => router.navigate("/account")} style={{ paddingHorizontal: 0 }} />
            </View>
          ) : null}
          {seesResults ? <Results read={results} /> : null}
        </>
      )}
    </Screen>
  );
}
