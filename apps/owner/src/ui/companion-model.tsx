import type { CompanionDisclosure, CompanionReportReason } from "@zs/contracts";
import { useState } from "react";
import { View } from "react-native";
import { useAgreement, useApp, useCompanion, useCompanionModel, useReport, useZone } from "../data/app";
import { Btn, Card, ErrorNote, Tray, Txt } from "./kit";
import { SPACE } from "./theme";
import { useToast } from "./toast";

/** CP-16: the exact words that Agree stands for, whole, before the button. */
const Terms = ({ offer }: { offer: CompanionDisclosure }) => (
  <View style={{ gap: SPACE[2] }}>
    <Txt type="card-title" accessibilityRole="header">{offer.title}</Txt>
    {offer.body.map((p) => <Txt key={p}>{p}</Txt>)}
  </View>
);
/** An owner's Agree does more than their own (CP-16). */
const ForTeam = ({ show }: { show: boolean }) => show ? <Txt type="ui" tone="muted">Your team can then agree too, each for themselves.</Txt> : null;
const row = { flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] } as const;

/** Under an answer that says "not understood". Agree asks the same sentence again, now with the model. */
export function CompanionOffer() {
  const { companion } = useApp(), { zone } = useZone(), { model, owner, offer } = useCompanionModel(), change = useAgreement(), { asked, later, busy } = useCompanion();
  const sentence = asked && "say" in asked ? asked : null;
  // A refusal can end the offer, and its reason still has to show.
  if (later || (!change.isError && (!model || !offer || !sentence))) return null;
  return (
    <Card style={{ gap: SPACE[3] }} testID="companion-offer">
      {offer ? <Terms offer={offer} /> : null}
      <ForTeam show={offer !== null && owner && model?.state === "off"} />
      {change.isError ? <ErrorNote error={change.error} /> : null}
      {model && offer && sentence ? (
        <View style={row}>
          <Btn label={offer.agree} busyLabel="Turning on…" busy={change.isPending} disabled={busy} hint="Turns this on and asks your last sentence again"
            onPress={() => void companion.after(() => change.mutateAsync({ provider: model.provider, wordingVersion: model.wordingVersion }), sentence, zone)} />
          <Btn variant="secondary" label="Not now" disabled={busy} onPress={companion.notNow} />
        </View>
      ) : null}
      {/* The answer to Agree was lost, and it did go through. */}
      {change.isError && model?.agreed && model.state === "on" && sentence ? (
        <Btn label="Ask again" disabled={busy} style={{ alignSelf: "flex-start" }} onPress={() => void companion.after(async () => change.reset(), sentence, zone)} />
      ) : null}
    </Card>
  );
}

const REASONS: readonly (readonly [CompanionReportReason, string])[] = [
  ["wrong_meaning", "It misunderstood me"], ["wrong_customer", "Wrong customer"], ["harmful", "Harmful or offensive"], ["other", "Something else"],
];
export function ReportAnswer({ reportId }: { reportId: string }) {
  const [open, setOpen] = useState(false), report = useReport(reportId), toast = useToast();
  if (report.isSuccess) return <Txt type="ui" tone="muted">Report sent.</Txt>;
  if (!open) return <Btn variant="ghost" label="Report this answer" onPress={() => setOpen(true)} style={{ alignSelf: "flex-start", paddingHorizontal: 0 }} />;
  return (
    <View style={{ gap: SPACE[2] }}>
      <Txt type="ui" weight={700} accessibilityRole="header">What was wrong?</Txt>
      <Txt type="ui" tone="muted">This sends the reason you pick, not your words.</Txt>
      <View style={row}>
        {REASONS.map(([reason, label]) => <Btn key={reason} variant="secondary" label={label} busyLabel="Sending…" busy={report.isPending && report.variables === reason}
          disabled={report.isPending} onPress={() => report.mutate(reason, { onSuccess: () => toast("Report sent.") })} />)}
      </View>
      {report.isError ? <ErrorNote error={report.error} /> : null}
      <Btn variant="ghost" label="Cancel" disabled={report.isPending} onPress={() => { report.reset(); setOpen(false); }} style={{ alignSelf: "flex-start", paddingHorizontal: 0 }} />
    </View>
  );
}

/** Account: how it stands for this member, with the way in and the way back. */
export function CompanionModelCard() {
  const { model, owner, offer } = useCompanionModel(), change = useAgreement(), toast = useToast();
  // A refusal can end the card, and its reason still has to show.
  if (!model) return change.isError ? <Tray title="AI companion"><Card><ErrorNote error={change.error} /></Card></Tray> : null;
  const stopped = owner ? "The AI model is stopped for your business. Your sentences are not sent to it." : "The AI model is stopped for your business. An owner has to resume it.";
  const says = model.state === "stopped" ? stopped
    : model.agreed ? model.state === "on" ? "The companion can ask an AI model when it does not recognise a sentence." : "You agreed to the AI model, but an owner has not turned it on."
      : offer ? null : model.state === "off" && !owner ? "The companion uses no AI model. An owner has to turn it on first." : "Update the app to use the companion with an AI model.";
  return (
    <Tray title="AI companion">
      <Card style={{ gap: SPACE[3] }} testID="companion-model">
        {says ? <Txt weight={700}>{says}</Txt> : null}
        {offer ? <Terms offer={offer} /> : null}
        <ForTeam show={offer !== null && owner && model.state === "off"} />
        {change.isError ? <ErrorNote error={change.error} /> : null}
        {offer ? <Btn label={offer.agree} busyLabel="Turning on…" busy={change.isPending} style={{ alignSelf: "flex-start" }}
          onPress={() => change.mutate({ provider: model.provider, wordingVersion: model.wordingVersion }, { onSuccess: () => toast("The companion can now ask the AI model.") })} /> : null}
        {model.agreed ? <Btn variant="secondary" label="Turn off for me" busyLabel="Turning off…" busy={change.isPending} style={{ alignSelf: "flex-start" }}
          onPress={() => change.mutate(null, { onSuccess: () => toast("Your sentences no longer go to the AI model.") })} /> : null}
      </Card>
    </Tray>
  );
}
