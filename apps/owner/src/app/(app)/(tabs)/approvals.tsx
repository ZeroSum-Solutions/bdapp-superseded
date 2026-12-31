import { isApiError, linkedNote, queueRows, type QueueRow } from "@zs/client";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef } from "react";
import { View } from "react-native";
import { useApprovals, useArrival, useArrived, useCan, useDesk, useMe, usePages, useZone } from "../../../data/app";
import { taps } from "../../../data/alerts";
import { session } from "../../../data/session";
import { arrivedFirst } from "../../../lib/alerts";
import { ApprovalCard, rowsKey, useStill } from "../../../ui/approval-card";
import { Btn, Card, Empty, ErrorNote, Loading, Notice, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { SPACE } from "../../../ui/theme";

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
  const still = useStill(rowsKey(rows));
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
