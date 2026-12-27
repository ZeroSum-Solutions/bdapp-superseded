import { useState } from "react";
import { Linking, View } from "react-native";
import { DASHBOARD_URL } from "../../../config";
import { useMe } from "../../../data/app";
import { session } from "../../../data/session";
import { authMessage } from "../../../lib/auth-client";
import { Btn, Card, Divider, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

const Row = ({ name, value }: { name: string; value: string }) => <View style={{ paddingVertical: SPACE[3], gap: 2 }}><Txt type="meta" tone="muted">{name}</Txt><Txt weight={700}>{value}</Txt></View>;

export default function Account() {
  const me = useMe(), { data } = me, [leaving, setLeaving] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const leave = async () => {
    setLeaving(true); setProblem(null);
    try { await session.signOut(); } catch (error) { setProblem(`You are still signed in. ${authMessage(error)}`); setLeaving(false); }
  };
  return (
    <Screen testID="account" refresh={() => me.refetch()}>
      <Title>Account</Title>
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
          <Txt tone="muted">Calendar, customers, your site and settings are on the web for now.</Txt>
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
