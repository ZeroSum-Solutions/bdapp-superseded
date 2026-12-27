import { router, Stack } from "expo-router";
import { useEffect } from "react";
import { AppProvider, useArrival } from "../../data/app";
import { ToastProvider } from "../../ui/toast";
import { FAMILY, useTheme } from "../../ui/kit";

/** A tapped alert opens Approvals, now or right after the sign-in. The screen itself puts the approval first. */
function Arrivals() {
  const arrival = useArrival();
  useEffect(() => { if (arrival) router.dismissTo("/approvals"); }, [arrival]);
  return null;
}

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
        <Arrivals />
      </AppProvider>
    </ToastProvider>
  );
}
