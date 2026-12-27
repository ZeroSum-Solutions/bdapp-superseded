import { Stack } from "expo-router";
import { AppProvider } from "../../data/app";
import { useTheme } from "../../ui/kit";

export default function AppLayout() {
  const { c } = useTheme();
  return (
    <AppProvider>
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="thread/[id]" options={{
          headerShown: true, title: "", headerBackTitle: "Inbox", headerTintColor: c.accent, headerShadowVisible: false, headerStyle: { backgroundColor: c.bg },
        }} />
      </Stack>
    </AppProvider>
  );
}
