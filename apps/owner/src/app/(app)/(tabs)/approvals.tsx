import {
  canApproveHere, canRetry, cardTitle, channelLabel, customerName, elsewhereText, failureText, goneText, isApiError, linkedNote, lookLink, payloadRows, queueRows, requesterLabel, retryLabel,
  type Decision, type QueueRow,
} from "@zs/client";
import { useFocusEffect } from "expo-router";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Linking, View } from "react-native";
import { DASHBOARD_URL } from "../../../config";
import { useApp, useApprovals, useArrival, useArrived, useCan, useDesk, useMe, usePages, useZone } from "../../../data/app";
import { taps } from "../../../data/alerts";
import { session } from "../../../data/session";
import { arrivedFirst } from "../../../lib/alerts";
import type { WaitingApproval } from "../../../lib/api";
import { isBusy, mayApprove, UPDATE_TEXT } from "../../../lib/desk";
import { Btn, Card, Divider, Empty, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt, useTheme, when } from "../../../ui/kit";
import { RADIUS, SPACE } from "../../../ui/theme";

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
function useStill(cards: string) {
  const [list, setList] = useState({ cards, moves: 0, still: false });
  // Counted, so a list that changes back starts a new wait too.
  if (list.cards !== cards) setList({ cards, moves: list.moves + 1, still: false });
  useEffect(() => { const timer = setTimeout(() => setList((l) => ({ ...l, still: true })), STILL_MS); return () => clearTimeout(timer); }, [list.moves]);
  return list.still && list.cards === cards;
}

function ApprovalCard({ row, waiting, zone, canDecide, still }: { row: QueueRow; waiting: WaitingApproval; zone: string; canDecide: boolean; still: boolean }) {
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

export default function Approvals() {
  const list = useApprovals(), me = useMe(), canDecide = useCan("approve"), { failures, busy } = useDesk(), { zone } = useZone();
  const loaded = usePages(list.data?.pages), arrival = useArrival(), arrived = useArrived(arrival), id = arrival?.approvalId ?? null;
  const lost = isApiError(arrived.error, "not_found"), standing = lost ? "missing" : arrived.data?.approval.standing;
  // In front, because the last item says how far back the list was loaded.
  const extra = arrived.data && standing === "pending" && !loaded.some((w) => w.approval.id === id) ? [arrived.data] : [];
  const items = [...extra, ...loaded], known = new Map(items.map((w) => [w.approval.id, w]));
  const rows = arrivedFirst(queueRows(items.map((w) => w.approval), failures, list.hasNextPage), id);
  const here = rows.some((r) => r.approval.id === id), over = !here && standing !== undefined ? linkedNote(standing) : null;
  // It leads until the owner goes to another screen. A session that ends takes this screen away too: what was not seen yet leads again after the sign-in.
  const seen = useRef<typeof arrival>(null), shown = id === null ? list.isSuccess : here || over !== null;
  useEffect(() => { if (shown) seen.current = arrival; }, [arrival, shown]);
  useFocusEffect(useCallback(() => () => { if (session.state().status === "signed_in") taps.clear(); else if (seen.current) taps.clear(seen.current); }, []));
  // A card that left the list keeps its retry: an approval that failed was tried from a card that showed everything.
  const waitingFor = ({ approval, failure }: QueueRow) => known.get(approval.id) ?? { approval, whole: failure?.decision === "approve" };
  const still = useStill(rows.map((r) => `${r.approval.id}:${r.failure ? r.failure.decision : ""}`).join());
  const failed = list.isError && !list.isFetchNextPageError;
  return (
    <Screen testID="approvals" top={arrival} refresh={() => Promise.all([list.refetch(), ...(id === null ? [] : [arrived.refetch()])])}>
      <View style={{ gap: SPACE[2] }}>
        <Title>Approvals</Title>
        {me.data ? <Txt tone="muted">{canDecide ? "Nothing here is sent or changed until you approve it." : "What you asked for. An owner approves or rejects each one."}</Txt> : null}
      </View>
      <Tray>
        {over ? <Notice tone="info">{over}</Notice> : null}
        {arrived.isError && !lost && !failed ? <ErrorNote error={arrived.error} retry={() => void arrived.refetch()} /> : null}
        {failed ? <ErrorNote error={list.error} retry={() => void list.refetch()} /> : null}
        {list.isPending || me.isPending || (rows.length === 0 && arrival && (list.isRefetching || (id !== null && arrived.isPending))) ? <Card><Loading label="Loading approvals" rows={4} /></Card>
          : rows.length > 0 ? rows.map((row) => <ApprovalCard key={row.approval.id} row={row} waiting={waitingFor(row)} zone={zone} canDecide={canDecide} still={still} />)
          : failed || (arrived.isError && !lost) ? null : (
            <Empty title="Nothing is waiting">{canDecide ? "Replies and other changes show here when they need your approval." : "Your requests show here until an owner decides."}</Empty>
          )}
        {list.isFetchNextPageError ? <ErrorNote error={list.error} retry={() => void list.fetchNextPage()} /> : null}
        {list.hasNextPage ? <Btn variant="secondary" label="Show older" busyLabel="Loading" busy={list.isFetchingNextPage} disabled={busy !== null || list.isFetching} onPress={() => void list.fetchNextPage()} /> : null}
      </Tray>
    </Screen>
  );
}
