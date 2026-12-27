import { BRIEFING_QUIET, type BriefingTarget, type HomeBriefing } from "@zs/contracts";
import { router } from "expo-router";
import { ArrowRightIcon, ArrowSquareOutIcon } from "phosphor-react-native";
import { Fragment } from "react";
import { Linking, Pressable, View } from "react-native";
import { DASHBOARD_URL } from "../config";
import { Divider, Txt, useTheme, when } from "./kit";
import { SPACE, TOUCH } from "./theme";

/** What this app has a screen for. Everything else opens the dashboard on the web, and its arrow says so. */
const HERE: Partial<Record<BriefingTarget, "/approvals" | "/inbox" | "/customers" | "/calendar">> = { approvals: "/approvals", inbox: "/inbox", customers: "/customers", calendar: "/calendar" };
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
export const BriefingLines = ({ briefing: b }: { briefing: HomeBriefing }) => (
  <>
    {b.lines.map((l, i) => <Fragment key={l.kind}>{i > 0 ? <Divider /> : null}<Line {...l} /></Fragment>)}
    {b.lines.length > 0 ? null : b.setup ? <Line {...b.setup} /> : <Txt>{BRIEFING_QUIET}</Txt>}
    {b.setup ? null : <Txt type="meta" tone="muted" style={{ marginTop: SPACE[2] }}>New leads and agent work since {when(b.since, b.zone)}.</Txt>}
  </>
);
