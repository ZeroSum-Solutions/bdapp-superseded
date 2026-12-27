import { relativeTime } from "@zs/client";
import type { ThreadSummary } from "@zs/contracts";
import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { Avatar, Card, Txt } from "./kit";
import { ThreadBadges } from "./thread-badges";
import { SPACE } from "./theme";

export function ThreadRow({ thread: t, now, zone }: { thread: ThreadSummary; now: number; zone: string }) {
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
