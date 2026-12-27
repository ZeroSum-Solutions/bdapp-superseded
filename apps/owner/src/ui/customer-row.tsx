import { contactName, formatPhone } from "@zs/client";
import type { ContactRecord } from "@zs/contracts";
import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { Avatar, Card, Txt } from "./kit";
import { SPACE } from "./theme";

export function CustomerRow({ customer: c, onPress }: { customer: ContactRecord; /** Instead of opening the record. */ onPress?: () => void }) {
  const name = contactName(c), reach = [c.email, formatPhone(c.phone)].find((r) => r && r !== name);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={reach ? `${name}, ${reach}` : name}
      onPress={onPress ?? (() => router.push({ pathname: "/customer/[id]", params: { id: c.id } }))} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      <Card style={{ flexDirection: "row", alignItems: "center", gap: SPACE[3] }}>
        <Avatar name={name} />
        <View style={{ flex: 1 }}>
          <Txt type="ui" weight={700} numberOfLines={1}>{name}</Txt>
          {reach ? <Txt type="ui" weight={400} tone="muted" numberOfLines={1}>{reach}</Txt> : null}
        </View>
      </Card>
    </Pressable>
  );
}
