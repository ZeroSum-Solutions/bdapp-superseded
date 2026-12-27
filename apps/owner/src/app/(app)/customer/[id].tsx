import { contactName, formatDate, formatPhone, isApiError, relativeTime } from "@zs/client";
import type { ConsentEvidence, ContactRecord } from "@zs/contracts";
import type { UseQueryResult } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { EnvelopeSimpleIcon, PhoneIcon } from "phosphor-react-native";
import { Fragment, type ReactNode } from "react";
import { Linking, Pressable, View } from "react-native";
import { useNow, useZone } from "../../../data/app";
import { useCustomer } from "../../../data/customers";
import { mailLink, noCustomer, stageOf, type Some } from "../../../lib/customers";
import { Avatar, Badge, Btn, Card, Divider, Empty, ErrorNote, Loading, Screen, Tray, Txt, useTheme, when, type Tone } from "../../../ui/kit";
import { SPACE, TOUCH } from "../../../ui/theme";
import { useToast } from "../../../ui/toast";

const Line = ({ title, note, badge }: { title: string; note?: string; badge?: { text: string; tone: Tone } | null }) => (
  <View accessible style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: SPACE[2], paddingVertical: SPACE[2] }}>
    <View style={{ flexShrink: 1, flexGrow: 1, minWidth: "55%" }}>
      <Txt type="ui" weight={700}>{title}</Txt>{note ? <Txt type="meta" tone="meta">{note}</Txt> : null}
    </View>
    {badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null}
  </View>
);
const Lines = ({ children }: { children: ReactNode[] }) => <>{children.map((line, i) => <Fragment key={i}>{i > 0 ? <Divider /> : null}{line}</Fragment>)}</>;

/** One read in its own card, so a refusal or a failure here hides nothing else (OA-14). */
function Rows<T>({ title, read, none, more, line, also }: { title: string; read: UseQueryResult<Some<T>>; none: string; more: string; line: (item: T) => ReactNode; also?: ReactNode }) {
  if (isApiError(read.error, "forbidden")) return <Tray title={title}><Card><Txt tone="muted">Your account cannot see these.</Txt></Card></Tray>;
  return (
    <Tray title={title}>
      {read.isError ? <ErrorNote error={read.error} retry={() => void read.refetch()} /> : null}
      {read.isPending ? <Card><Loading label={`Loading ${title.toLowerCase()}`} rows={2} /></Card> : read.data ? (
        <Card>
          {read.data.items.length === 0 ? <Txt tone="muted">{none}</Txt> : <Lines>{read.data.items.map(line)}</Lines>}
          {read.data.more ? <Txt type="meta" tone="meta" style={{ paddingTop: SPACE[2] }}>{more}</Txt> : null}
        </Card>
      ) : null}
      {read.data?.items.length ? also : null}
    </Tray>
  );
}

function Reach({ customer: c }: { customer: ContactRecord }) {
  const theme = useTheme(), toast = useToast();
  const open = (url: string, failed: string) => void Linking.openURL(url).catch(() => toast(failed));
  return (
    <Tray title="Contact">
      <Card style={{ gap: SPACE[3] }}>
        {c.email ? <>
          <Txt selectable>{c.email}</Txt>
          <Btn variant="secondary" label="Send an email" spoken={`Send an email to ${c.email}`} icon={<EnvelopeSimpleIcon size={18} color={theme.c.fg} />} onPress={() => open(mailLink(c.email!), "This phone has no mail app set up.")} />
        </> : null}
        {c.phone ? <>
          <Txt selectable>{formatPhone(c.phone)}</Txt>
          <Btn variant="secondary" label="Call" spoken={`Call ${formatPhone(c.phone)}`} icon={<PhoneIcon size={18} color={theme.c.fg} />} onPress={() => open(`tel:${c.phone}`, "This phone cannot make calls.")} />
        </> : null}
      </Card>
    </Tray>
  );
}
function consent(label: string, evidence: ConsentEvidence | null, zone: string) {
  const badge = !evidence ? { text: "Not asked", tone: "neutral" as const } : evidence.status === "granted" ? { text: "Allowed", tone: "success" as const } : { text: "Declined", tone: "danger" as const };
  return <Line title={label} note={evidence ? `${evidence.source}, ${formatDate(evidence.recordedAt, zone)}` : "No record yet"} badge={badge} />;
}

export default function Customer() {
  const { id } = useLocalSearchParams<{ id: string }>(), { zone } = useZone(), now = useNow();
  const { record, deals, pipelines, appointments } = useCustomer(id), c = record.data;
  if (record.isError && noCustomer(record.error)) {
    return <Screen dock={false}><Tray><Empty title="We could not find that customer">The link may be wrong, or this account cannot open that record.</Empty></Tray></Screen>;
  }
  if (!c) {
    return (
      <Screen dock={false}><Tray>
        {record.isError ? <ErrorNote error={record.error} retry={() => void record.refetch()} /> : <Card><Loading label="Loading customer" rows={4} /></Card>}
      </Tray></Screen>
    );
  }
  const name = contactName(c);
  return (
    <Screen dock={false} testID="customer" refresh={() => Promise.all([record, deals, pipelines, appointments].map((read) => read.refetch()))}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE[4] }}>
        <Avatar name={name} size={56} />
        <View style={{ flex: 1 }}>
          <Txt type="page-title" accessibilityRole="header">{name}</Txt>
          <Txt type="ui" weight={400} tone="muted">Customer since {formatDate(c.createdAt, zone)}</Txt>
        </View>
      </View>
      {record.isError ? <ErrorNote error={record.error} retry={() => void record.refetch()} /> : null}
      <Reach customer={c} />
      <Rows title="Deals" read={deals} also={pipelines.isError ? <ErrorNote error={pipelines.error} message="We could not load the stages of these deals." retry={() => void pipelines.refetch()} /> : null} none="No deals yet. Deals for this customer show here." more="These are the 20 updated last. The rest are on the web." line={(d) => {
        const stage = stageOf(pipelines.data, d);
        return <Line title={d.title} note={`Updated ${relativeTime(d.updatedAt, now, zone).toLowerCase()}`} badge={stage && { text: stage.name, tone: "accent" }} />;
      }} />
      <Rows title="Coming appointments" read={appointments} none="No appointments to come. Past ones are on the web." more="These are the next 20. The rest are on the web."
        line={(b) => (
          <Pressable accessibilityRole="button" accessibilityLabel={`Appointment ${when(b.startsAt, zone)}`} onPress={() => router.push({ pathname: "/booking/[id]", params: { id: b.id } })}
            style={({ pressed }) => ({ minHeight: TOUCH, justifyContent: "center", opacity: pressed ? 0.6 : 1 })}><Line title={when(b.startsAt, zone)} /></Pressable>
        )} />
      <Tray title="Marketing permission">
        <Card><Lines>{[consent("Email", c.consent.email, zone), consent("Text messages", c.consent.sms, zone)]}</Lines></Card>
      </Tray>
    </Screen>
  );
}
