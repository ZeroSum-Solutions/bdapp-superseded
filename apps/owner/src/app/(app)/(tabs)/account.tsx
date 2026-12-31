import { isApiError } from "@zs/client";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, View } from "react-native";
import { DASHBOARD_URL } from "../../../config";
import { useAlerts, useMe, useSignOut } from "../../../data/app";
import { authMessage } from "../../../lib/auth-client";
import { Btn, Card, Divider, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { AlertsCard } from "../../../ui/alerts-card";
import { CompanionModelCard } from "../../../ui/companion-model";
import { VoiceCard } from "../../../ui/voice";
import { SPACE } from "../../../ui/theme";

const Row = ({ name, value }: { name: string; value: string }) => <View style={{ paddingVertical: SPACE[3], gap: 2 }}><Txt type="meta" tone="muted">{name}</Txt><Txt weight={700}>{value}</Txt></View>;

export default function Account() {
  const client = useQueryClient(), me = useMe(), { data } = me, alerts = useAlerts(), signOut = useSignOut(), [leaving, setLeaving] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const leave = async () => {
    setLeaving(true); setProblem(null);
    try { await signOut(); } catch (error) { setProblem(`You are still signed in. ${isApiError(error) ? error.message : authMessage(error)}`); setLeaving(false); }
  };
  return (
    <Screen testID="account" refresh={() => Promise.all([me.refetch(), client.invalidateQueries({ queryKey: ["alerts"] }), client.invalidateQueries({ queryKey: ["companion"] })])}>
      <Title>Account</Title>
      {alerts ? <AlertsCard here={alerts} /> : null}
      <VoiceCard />
      <CompanionModelCard />
      <Tray title="You">
        <Card>
          {me.isError ? <ErrorNote error={me.error} retry={() => void me.refetch()} /> : null}
          {data ? (
            <>
              <Row name="Business" value={data.businessName ?? "No name yet"} /><Divider />
              <Row name="Signed in as" value={data.email ?? "No email on file"} /><Divider />
              <Row name="Role" value={data.role === "owner" ? "Owner" : "Staff"} />
            </>
          ) : me.isError ? null : <Loading label="Loading your account" />}
        </Card>
        <Card style={{ gap: SPACE[3] }}>
          <Txt tone="muted">Calendar, your pipeline, your site and settings are on the web for now.</Txt>
          <Btn variant="secondary" label="Open the dashboard" onPress={() => void Linking.openURL(DASHBOARD_URL)} />
        </Card>
        <Card style={{ gap: SPACE[3] }}>
          {problem ? <Notice tone="danger">{problem}</Notice> : null}
          <Btn variant="secondary" label="Sign out" busyLabel="Signing out…" busy={leaving} onPress={() => void leave()} />
        </Card>
      </Tray>
    </Screen>
  );
}
