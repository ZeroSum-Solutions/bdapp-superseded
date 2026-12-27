import { relativeTime } from "@zs/client";
import type { ThreadSummary } from "@zs/contracts";
import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { useNow, usePages, useThreads, useZone } from "../../../data/app";
import { Avatar, Btn, Card, Empty, ErrorNote, Loading, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { ThreadBadges } from "../../../ui/thread-badges";
import { SPACE } from "../../../ui/theme";

function Row({ thread: t, now, zone }: { thread: ThreadSummary; now: number; zone: string }) {
  const says = [t.name, t.needsReply && "Needs reply", t.needsReview && "Needs review", t.drafts > 0 && `${t.drafts} draft${t.drafts === 1 ? "" : "s"}`, t.preview ?? "No message", relativeTime(t.lastActivityAt, now, zone)];
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={says.filter(Boolean).join(", ")} onPress={() => router.push({ pathname: "/thread/[id]", params: { id: t.id } })}
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      <Card style={{ flexDirection: "row", gap: SPACE[3] }}>
        <Avatar name={t.name} />
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: SPACE[2] }}>
            <Txt type="ui" weight={t.needsReply || t.needsReview ? 800 : 700} numberOfLines={1} style={{ flex: 1 }}>{t.name}</Txt>
            <Txt type="meta" weight={600} tone="meta">{relativeTime(t.lastActivityAt, now, zone)}</Txt>
          </View>
          <Txt type="ui" weight={400} tone="muted" numberOfLines={2}>{t.preview?.replace(/\s+/g, " ") ?? "No message"}</Txt>
          <ThreadBadges thread={t} />
        </View>
      </Card>
    </Pressable>
  );
}

export default function Inbox() {
  const threads = useThreads(), { zone } = useZone(), now = useNow(), items = usePages(threads.data?.pages);
  const failed = threads.isError && !threads.isFetchNextPageError;
  return (
    <Screen testID="inbox" refresh={() => threads.refetch()}>
      <View style={{ gap: SPACE[2] }}><Title>Inbox</Title><Txt tone="muted">Website requests, emails and your replies, one thread per customer or sender.</Txt></View>
      <Tray title="Conversations">
        {failed ? <ErrorNote error={threads.error} retry={() => void threads.refetch()} /> : null}
        {threads.isPending ? <Card><Loading label="Loading conversations" rows={5} /></Card>
          : items.length > 0 ? items.map((t) => <Row key={t.id} thread={t} now={now} zone={zone} />)
          : failed ? null : <Empty title="No conversations yet">Website requests, emails and your replies show here, one thread per customer or sender.</Empty>}
        {threads.isFetchNextPageError ? <ErrorNote error={threads.error} retry={() => void threads.fetchNextPage()} /> : null}
        {threads.hasNextPage ? <Btn variant="secondary" label="Show more conversations" busyLabel="Loading" busy={threads.isFetchingNextPage} onPress={() => void threads.fetchNextPage()} /> : null}
      </Tray>
    </Screen>
  );
}
