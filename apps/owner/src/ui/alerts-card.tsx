import { Linking, View } from "react-native";
import { useAlertSwitch } from "../data/app";
import type { AlertsHere, PhoneAlerts } from "../lib/alerts";
import { Btn, Card, ErrorNote, Tray, Txt } from "./kit";
import { SPACE } from "./theme";
import { useToast } from "./toast";

const SAYS: Record<PhoneAlerts, string> = {
  on: "Alerts are on for this phone.",
  off: "Alerts are off on this phone.",
  other: "Alerts are off for you on this phone. Somebody else who signed in here may still get theirs on it.",
  blocked: "Alerts are off on this phone. Its settings block them for this app. Allow notifications there, then come back here.",
};

export function AlertsCard({ here: { offered, state } }: { here: AlertsHere }) {
  const change = useAlertSwitch(), toast = useToast(), to = change.isPending ? change.variables : null;
  const turn = (on: boolean) => change.mutate(on, {
    // No answer to the phone's question is no error: the card then says that the settings block them.
    onSuccess: (done) => { if (done !== false) toast(on ? "Alerts are on for this phone." : "Alerts are off on this phone."); },
  });
  return (
    <Tray title="Alerts">
      <Card style={{ gap: SPACE[3] }} testID="alerts">
        <Txt weight={700}>{state === "on" && !offered ? "This phone is signed up for alerts, but none are being sent at the moment." : SAYS[state]}</Txt>
        {offered ? <Txt type="ui" tone="muted">One alert on this phone when something waits for your approval. It never says who or what it is about.</Txt> : null}
        {change.isError ? <ErrorNote error={change.error} message={change.variables
          ? "Alerts could not be turned on. Check your connection and try again." : "Alerts could not be turned off. Check your connection and try again."} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
          {state === "blocked" ? <Btn variant="secondary" label="Open settings" onPress={() => void Linking.openSettings()} /> : null}
          {offered && (state === "off" || state === "other")
            ? <Btn label="Turn on alerts" busyLabel="Turning on…" busy={to === true} disabled={change.isPending} onPress={() => turn(true)} /> : null}
          {state === "on" || state === "other"
            ? <Btn variant="secondary" label="Turn off alerts" busyLabel="Turning off…" busy={to === false} disabled={change.isPending} onPress={() => turn(false)} /> : null}
        </View>
      </Card>
    </Tray>
  );
}
