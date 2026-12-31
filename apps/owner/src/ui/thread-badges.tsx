import type { ThreadSummary } from "@zs/contracts";
import { View } from "react-native";
import { Badge } from "./kit";

export function ThreadBadges({ thread: t }: { thread: ThreadSummary }) {
  if (t.kind === "customer" && !t.needsReply && !t.needsReview && t.drafts === 0) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
      {t.kind === "visitor" ? <Badge>Website visitor</Badge> : t.kind === "sender" ? <Badge>Email sender</Badge> : null}
      {t.needsReply ? <Badge tone="info">Needs reply</Badge> : null}{t.needsReview ? <Badge tone="warn">Needs review</Badge> : null}
      {t.drafts > 0 ? <Badge tone="accent">{`${t.drafts} draft${t.drafts === 1 ? "" : "s"}`}</Badge> : null}
    </View>
  );
}
