import { appCodeSchema } from "@zs/contracts";
import { useState } from "react";
import { KeyboardAvoidingView, Platform } from "react-native";
import { auth, session, useSession } from "../data/session";
import { authMessage } from "../lib/auth-client";
import { Btn, Card, Field, Notice, Screen, Title, Tray, Txt } from "../ui/kit";
import { SPACE } from "../ui/theme";

export default function SignIn() {
  const { ended } = useSession(), [email, setEmail] = useState(""), [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null), [busy, setBusy] = useState<"send" | "verify" | null>(null), [problem, setProblem] = useState<string | null>(null);
  const run = async (kind: "send" | "verify", work: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind); setProblem(null);
    try { await work(); } catch (error) { setProblem(authMessage(error)); } finally { setBusy(null); }
  };
  const send = (address: string) => run("send", async () => { await auth.sendCode(address); setSentTo(address); setCode(""); });
  const goodCode = appCodeSchema.safeParse(code.trim()).success;
  const verify = () => { if (sentTo && goodCode) void run("verify", () => session.verify(sentTo, code.trim())); };
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Screen testID="sign-in">
        <Title>{sentTo ? "Check your email" : "Sign in"}</Title>
        <Tray>
          <Card style={{ gap: SPACE[4] }}>
            {ended && !sentTo ? <Notice tone="info">Your session ended. Sign in again.</Notice> : null}
            {sentTo ? (
              <>
                <Txt tone="fg-2">If {sentTo} belongs to someone on the team, a sign-in code is on its way.</Txt>
                <Field key="code" label="Code" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ""))} maxLength={10} autoFocus
                  keyboardType="number-pad" textContentType="oneTimeCode" autoComplete="one-time-code" onSubmitEditing={verify} />
              </>
            ) : (
              <>
                <Txt tone="fg-2">Enter your email address. We will email you a code that signs you in.</Txt>
                <Field key="email" label="Email" value={email} onChangeText={setEmail} placeholder="name@example.com" keyboardType="email-address" returnKeyType="go"
                  autoCapitalize="none" autoCorrect={false} autoComplete="email" textContentType="emailAddress" onSubmitEditing={() => { if (email.trim()) void send(email.trim()); }} />
              </>
            )}
            {problem ? <Notice tone="danger">{problem}</Notice> : null}
            {sentTo ? <Btn label="Sign in" busyLabel="Signing in…" busy={busy === "verify"} disabled={!goodCode || busy !== null} onPress={verify} />
              : <Btn label="Email me a code" busyLabel="Sending…" busy={busy === "send"} disabled={!email.trim()} onPress={() => void send(email.trim())} />}
            {sentTo ? (
              <>
                <Btn variant="secondary" label="Send a new code" busyLabel="Sending…" busy={busy === "send"} disabled={busy !== null} onPress={() => void send(sentTo)} />
                <Btn variant="ghost" label="Use a different email" disabled={busy !== null} onPress={() => { setSentTo(null); setProblem(null); }} />
              </>
            ) : null}
          </Card>
        </Tray>
      </Screen>
    </KeyboardAvoidingView>
  );
}
