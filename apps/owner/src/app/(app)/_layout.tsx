import { Stack } from "expo-router";
import { AppProvider } from "../../data/app";
import { ToastProvider } from "../../ui/toast";
import { FAMILY, useTheme } from "../../ui/kit";

export default function AppLayout() {
  const { c } = useTheme();
  return (
    <ToastProvider>
      <AppProvider>
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="thread/[id]" options={{
            headerShown: true, title: "Conversation", headerTitleStyle: { color: c.fg, fontFamily: FAMILY[700], fontSize: 16 }, headerBackTitle: "Inbox", headerTintColor: c.accent, headerShadowVisible: false, headerStyle: { backgroundColor: c.bg },
          }} />
        </Stack>
      </AppProvider>
    </ToastProvider>
  );
}
