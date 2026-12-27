import { Manrope_400Regular, Manrope_600SemiBold, Manrope_700Bold, Manrope_800ExtraBold, useFonts } from "@expo-google-fonts/manrope";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { AppState, View } from "react-native";
import { configured } from "../config";
import { listenForTaps } from "../data/alerts";
import { notice } from "../data/companion";
import { session, useSession } from "../data/session";
import { Btn, Txt, useTheme } from "../ui/kit";
import { SPACE } from "../ui/theme";

void SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const { c, scheme } = useTheme(), { status } = useSession();
  const [fonts, fontError] = useFonts({ Manrope_400Regular, Manrope_600SemiBold, Manrope_700Bold, Manrope_800ExtraBold });
  const ready = (fonts || fontError !== null) && status !== "loading";
  useEffect(() => { void session.restore(); }, []);
  useEffect(listenForTaps, []);
  useEffect(() => { if (ready) SplashScreen.hide(); }, [ready]);
  // However the session ended, also before this start of the app, its notice goes with it (companion.md CP-11).
  useEffect(() => { if (status === "signed_out") void notice.forget(); }, [status]);
  useEffect(() => {
    if (status !== "unreadable") return;
    const sub = AppState.addEventListener("change", (s) => { if (s === "active") void session.restore(); });
    return () => sub.remove();
  }, [status]);
  if (!ready) return null;
  if (!configured || status === "unreadable") {
    return (
      <View style={{ flex: 1, justifyContent: "center", gap: SPACE[4], padding: SPACE[6], backgroundColor: c.bg }}>
        <Txt type="card-title" accessibilityRole="header">{configured ? "Your sign-in could not be read" : "This build is not set up"}</Txt>
        <Txt tone="muted">{configured ? "Unlock your phone, then try again. You are still signed in." : "It has no server address, so it cannot sign in. Install a newer build."}</Txt>
        {configured ? <Btn label="Try again" onPress={() => void session.restore()} style={{ alignSelf: "flex-start" }} /> : null}
      </View>
    );
  }
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;
  const nav = { ...base, colors: { ...base.colors, primary: c.accent, background: c.bg, card: c.bg, text: c.fg, border: c.border } };
  const signedIn = status === "signed_in";
  return (
    <ThemeProvider value={nav}>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
        <Stack.Protected guard={signedIn}><Stack.Screen name="(app)" /></Stack.Protected>
        <Stack.Protected guard={!signedIn}><Stack.Screen name="sign-in" /></Stack.Protected>
      </Stack>
    </ThemeProvider>
  );
}
