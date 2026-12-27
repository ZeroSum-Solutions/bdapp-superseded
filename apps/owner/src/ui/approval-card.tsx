import {
  canApproveHere, canRetry, cardTitle, channelLabel, customerName, elsewhereText, failureText, goneText, lookLink, payloadRows, requesterLabel, retryLabel,
  type Decision, type QueueRow,
} from "@zs/client";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Linking, View } from "react-native";
import { DASHBOARD_URL } from "../config";
import { useApp, useDesk } from "../data/app";
import type { WaitingApproval } from "../lib/api";
import { isBusy, mayApprove, UPDATE_TEXT } from "../lib/desk";
import { Btn, Card, Divider, ErrorNote, Txt, useTheme, when } from "./kit";
import { RADIUS, SPACE } from "./theme";

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <View style={{ paddingVertical: SPACE[3], gap: 2 }}><Txt type="meta" tone="muted">{name}</Txt>{children}</View>
);
function Facts({ waiting: { approval: a }, zone }: { waiting: WaitingApproval; zone: string }) {
  const { c } = useTheme();
  const rows: [string, ReactNode][] = a.send ? [
    ["To", <><Txt weight={700}>{customerName(a) ?? "No name on file"}</Txt><Txt selectable>{a.send.destination ?? "No address when this was written"}</Txt></>],
    ["Channel", <Txt>{channelLabel(a.send.channel)}</Txt>],
    ...(a.send.subject === null ? [] : [["Subject", <Txt>{a.send.subject}</Txt>] satisfies [string, ReactNode]]),
    ["Message", <Txt>{a.send.body}</Txt>],
  ] : [
    ["Action", <Txt>{a.actionType}</Txt>],
    ["Record", <><Txt>{customerName(a) ?? a.target.type}</Txt><Txt type="meta" tone="meta">{a.target.id}</Txt></>],
    ["What will run", (
      <View style={{ marginTop: SPACE[1], padding: SPACE[3], gap: SPACE[2], borderRadius: RADIUS.md, backgroundColor: c.inset }}>
        {payloadRows(a.payload).map(([name, text]) => <View key={name}><Txt type="meta" tone="muted">{name}</Txt><Txt>{text}</Txt></View>)}
      </View>
    )],
    ["Note from who asked", <Txt>{a.summary}</Txt>],
  ];
  rows.push(["Asked by", <><Txt>{requesterLabel(a)}</Txt><Txt type="meta" tone="meta">{when(a.requestedAt, zone)}</Txt></>], ["Expires", <Txt>{when(a.expiresAt, zone)}</Txt>]);
  return <View>{rows.map(([name, value], i) => <Fragment key={name}>{i > 0 ? <Divider /> : null}<Fact name={name}>{value}</Fact></Fragment>)}</View>;
}

/** A card that leaves pulls the next one up, so a second tap could land on a card nobody read. Buttons wait until the list has been still. */
const STILL_MS = 800;
export function useStill(cards: string) {
  const [list, setList] = useState({ cards, moves: 0, still: false });
  // Counted, so a list that changes back starts a new wait too.
  if (list.cards !== cards) setList({ cards, moves: list.moves + 1, still: false });
  useEffect(() => { const timer = setTimeout(() => setList((l) => ({ ...l, still: true })), STILL_MS); return () => clearTimeout(timer); }, [list.moves]);
  return list.still && list.cards === cards;
}

export function ApprovalCard({ row, waiting, zone, canDecide, still }: { row: QueueRow; waiting: WaitingApproval; zone: string; canDecide: boolean; still: boolean }) {
  const { desk } = useApp(), state = useDesk(), { approval: a, failure, gone } = row;
  const title = cardTitle(a), look = lookLink(a), note = canApproveHere(a) && !waiting.whole ? UPDATE_TEXT : elsewhereText(a);
  const about = a.send ? `To ${a.send.destination ?? "no address"}. ${a.send.body}` : a.summary;
  const button = (decision: Decision, label: string, busyLabel: string) => (
    <Btn style={{ flex: 1 }} variant={decision === "approve" ? "primary" : "secondary"} label={label} busyLabel={busyLabel} spoken={`${label}: ${title}`} hint={about}
      busy={isBusy(state, row, decision)} disabled={state.busy !== null || !still} onPress={() => void desk.decide(waiting, decision)} />
  );
  return (
    <Card testID="approval-card">
      <Txt type="card-title" accessibilityRole="header">{title}</Txt>
      <Facts waiting={waiting} zone={zone} />
      <View style={{ gap: SPACE[3] }}>
        {canDecide && !gone && note ? <Txt type="ui" tone="fg-2">{note}</Txt> : null}
        {look && !gone ? <Btn variant="ghost" label={`${look.label} on the web`} onPress={() => void Linking.openURL(`${DASHBOARD_URL}${look.href}`)} style={{ alignSelf: "flex-start", paddingHorizontal: 0 }} /> : null}
        {failure ? <ErrorNote error={failure.error} message={failureText(failure)} /> : null}
        {failure && gone && goneText(failure) ? <Txt type="ui" tone="muted">{goneText(failure)}</Txt> : null}
        {canDecide ? (
          <View style={{ flexDirection: "row", gap: SPACE[2] }}>
            {gone ? <Btn style={{ flex: 1 }} variant="ghost" label="Dismiss" spoken={`Dismiss: ${title}`} onPress={() => desk.dismiss(a.id)} /> : button("reject", "Reject", "Rejecting…")}
            {!gone ? (mayApprove(waiting) ? button("approve", "Approve", "Approving…") : null)
              : failure && canRetry(failure) ? button(failure.decision, retryLabel(failure), "Trying…") : null}
          </View>
        ) : null}
      </View>
    </Card>
  );
}
/** What `useStill` watches: which cards there are, and which of them failed. */
export const rowsKey = (rows: readonly QueueRow[]) => rows.map((r) => `${r.approval.id}:${r.failure ? r.failure.decision : ""}`).join();
