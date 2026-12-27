import { View } from "react-native";
import { useNow, usePages, useThreads, useZone } from "../../../data/app";
import { Btn, Card, Empty, ErrorNote, Loading, Screen, Title, Tray, Txt } from "../../../ui/kit";
import { ThreadRow } from "../../../ui/thread-row";
import { SPACE } from "../../../ui/theme";

export default function Inbox() {
  const threads = useThreads(), { zone } = useZone(), now = useNow(), items = usePages(threads.data?.pages);
  const failed = threads.isError && !threads.isFetchNextPageError;
  return (
    <Screen testID="inbox" refresh={() => threads.refetch()}>
      <View style={{ gap: SPACE[2] }}><Title>Inbox</Title><Txt tone="muted">Website requests, emails and your replies, one thread per customer or sender.</Txt></View>
      <Tray title="Conversations">
        {failed ? <ErrorNote error={threads.error} retry={() => void threads.refetch()} /> : null}
        {threads.isPending ? <Card><Loading label="Loading conversations" rows={5} /></Card>
          : items.length > 0 ? items.map((t) => <ThreadRow key={t.id} thread={t} now={now} zone={zone} />)
          : failed ? null : <Empty title="No conversations yet">Website requests, emails and your replies show here, one thread per customer or sender.</Empty>}
        {threads.isFetchNextPageError ? <ErrorNote error={threads.error} retry={() => void threads.fetchNextPage()} /> : null}
        {threads.hasNextPage ? <Btn variant="secondary" label="Show more conversations" busyLabel="Loading" busy={threads.isFetchingNextPage} onPress={() => void threads.fetchNextPage()} /> : null}
      </Tray>
    </Screen>
  );
}
