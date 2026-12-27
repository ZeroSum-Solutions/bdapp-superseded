import { useQueryClient } from "@tanstack/react-query";
import { router, Stack } from "expo-router";
import { useEffect } from "react";
import { AppProvider, useArrival } from "../../data/app";
import { ToastProvider } from "../../ui/toast";
import { FAMILY, useTheme } from "../../ui/kit";

/** A tapped alert opens Approvals, now or right after the sign-in. The screen itself puts the approval first. */
function Arrivals() {
  const arrival = useArrival(), client = useQueryClient();
  useEffect(() => {
    if (!arrival) return;
    // The alert knows of something that the lists on this phone may not have yet.
    for (const key of ["approvals", "approvalCount", "approval"]) void client.invalidateQueries({ queryKey: [key] });
    router.dismissTo("/approvals");
  }, [arrival, client]);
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
