import { approvalSummarySchema } from "@zs/contracts";
import { Text, View } from "react-native";
export default function Home() {
  return <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}><Text>{`waiting: ${approvalSummarySchema.parse({ pending: 3 }).pending}`}</Text></View>;
}
