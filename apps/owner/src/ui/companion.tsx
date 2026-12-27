import { formatPhone, formatRange, formatTime, isApiError, queueRows, zonedDateKey, type QueueRow } from "@zs/client";
import { MAX_SAY, type BookingSummary, type CompanionCard, type CompanionCardOf, type CompanionIntent } from "@zs/contracts";
import { router, useIsFocused } from "expo-router";
import { Fragment, useEffect, useState } from "react";
import { AccessibilityInfo, Keyboard, useWindowDimensions, View } from "react-native";
import { useAiNotice, useApp, useCan, useCompanion, useDesk, useNamedApprovals, useNow, useOpened, useResumeAgents, useVoice, useZone } from "../data/app";
import type { Answer } from "../lib/api";
import { undoUntil } from "../lib/companion";
import { ApprovalCard, rowsKey, useStill } from "./approval-card";
import { BriefingLines } from "./briefing-lines";
import { CompanionOffer, ReportAnswer } from "./companion-model";
import { Avatar, Badge, Btn, Card, Divider, ErrorNote, Field, Loading, Notice, Tray, Txt, useTheme, when } from "./kit";
import { ResultTiles } from "./results";
import { RADIUS, SPACE } from "./theme";
import { ThreadRow } from "./thread-row";
import { Listening, StopReading, TalkBtn, VoiceNote, YouSaid } from "./voice";

type Of<K extends CompanionCard["kind"]> = { card: CompanionCardOf<K> };
/** One turn at a time (CP-11), so every button that starts one waits while another runs. */
function useTurn() {
  const { companion } = useApp(), { zone } = useZone(), state = useCompanion();
  return { ...state, companion, zone, tap: (intent: CompanionIntent) => void companion.tap(intent, zone) };
}
const openThread = (id: string) => router.push({ pathname: "/thread/[id]", params: { id } });

export function CompanionBox() {
  const { companion, zone, text, busy, error, failed, failedAloud } = useTurn(), { voice } = useApp(), { phase } = useVoice(), focused = useIsFocused(), notice = useAiNotice(), large = useWindowDimensions().fontScale > 1.5;
  useEffect(() => { voice?.home(focused); return () => voice?.home(false); }, [voice, focused]);
  const empty = text.trim() === "", send = () => { Keyboard.dismiss(); void companion.send(zone); };
  return (
    <Tray title="AI companion" testID="companion">
      <Card style={{ gap: SPACE[3] }}>
        {notice.due ? (
          <Notice tone="info" action={<Btn variant="secondary" label="Got it" onPress={notice.read} style={{ alignSelf: "flex-start" }} />}>
            This is an AI and it can make mistakes. It never sends or approves anything from your words. You do that with a tap.
          </Notice>
        ) : null}
        {phase !== "idle" ? <Listening /> : <View key={large ? "stacked" : "row"} style={large ? { gap: SPACE[2] } : { flexDirection: "row", alignItems: "flex-end", gap: SPACE[2] }}>
          <View style={large ? null : { flex: 1 }}>
            <Field quiet label="Message to the AI companion" placeholder="Ask, or write a reply" value={text} onChangeText={companion.type} multiline maxLength={MAX_SAY}
              style={{ maxHeight: large ? 280 : 160, textAlignVertical: "top" }} />
          </View>
          {voice && empty && !busy ? <TalkBtn />
            : <Btn label="Send" busyLabel="Working…" busy={busy} disabled={empty} onPress={send} style={{ minHeight: 48 }} />}
        </View>}
        <VoiceNote />
        {failed && failedAloud && "say" in failed ? <YouSaid words={failed.say} /> : null}
        {failed ? <ErrorNote error={error} retry={() => void companion.again(zone)} /> : null}
      </Card>
    </Tray>
  );
}

export function CompanionAnswer({ answer }: { answer: Answer }) {
  const { companion, busy, at, asked, askedAloud } = useTurn(), { voice } = useApp();
  useEffect(() => AccessibilityInfo.announceForAccessibility(answer.text), [answer]);
  return (
    <Tray testID="companion-answer">
      <Card style={{ gap: SPACE[3] }}>
        {askedAloud && asked && "say" in asked ? <YouSaid words={asked.say} /> : null}
        <Txt weight={700}>{answer.text}</Txt>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
          <StopReading />
          <Btn variant="secondary" label="Back to your briefing" disabled={busy} onPress={() => { voice?.hush(); companion.back(); }} />
        </View>
        {answer.reportId ? <ReportAnswer reportId={answer.reportId} /> : null}
      </Card>
      {answer.cards.map((card, i) => <AnyCard key={`${at}-${i}`} card={card} />)}
      {answer.intent === null ? <CompanionOffer /> : null}
    </Tray>
  );
}
function AnyCard({ card }: { card: CompanionCard }) {
  const now = useNow(), { zone } = useZone();
  switch (card.kind) {
    case "briefing": return <Briefing card={card} />;
    case "approvals": return <Approvals card={card} />;
    case "threads": return card.threads.map((t) => <ThreadRow key={t.id} thread={t} now={now} zone={zone} />);
    case "bookings": return <Bookings card={card} />;
    case "results": return <ResultTiles data={card.results} />;
    case "customer": return <Customer card={card} />;
    case "agents": return <Agents card={card} />;
    case "draft": return <Draft card={card} />;
    case "choice": return <Choice card={card} />;
  }
}

function Briefing({ card: { briefing } }: Of<"briefing">) {
  useOpened(briefing, true);
  return <Card style={{ gap: SPACE[1] }}><BriefingLines briefing={briefing} /></Card>;
}

/** The same cards and the same desk as the Approvals screen: only a tap on what is shown decides (CP-5, OA-9, OA-12). */
function Approvals({ card }: Of<"approvals">) {
  // One that this member may not see any more leaves for good: a later error of another kind does not bring back what was loaded before.
  const all = useNamedApprovals(card.ids), [gone, setGone] = useState<readonly string[]>([]);
  const denied = card.ids.filter((id, i) => !gone.includes(id) && (isApiError(all[i]!.error, "not_found") || isApiError(all[i]!.error, "forbidden")));
  if (denied.length > 0) setGone([...gone, ...denied]);
  const ids = card.ids.filter((id) => !gone.includes(id) && !denied.includes(id)), reads = all.filter((_, i) => ids.includes(card.ids[i]!)), canDecide = useCan("approve"), { failures } = useDesk(), { zone } = useZone();
  const known = new Map(reads.flatMap((r) => r.data ? [[r.data.approval.id, r.data] as const] : []));
  const rows = queueRows([...known.values()].map((w) => w.approval).filter((a) => a.standing === "pending"), new Map([...failures].filter(([id]) => ids.includes(id))));
  // The wait starts when the cards show, not while they load.
  const loading = reads.some((r) => r.isPending), still = useStill(loading ? "" : rowsKey(rows)), failed = reads.find((r) => r.isError && !r.data);
  const waitingFor = ({ approval, failure }: QueueRow) => known.get(approval.id) ?? { approval, whole: failure?.decision === "approve" };
  return (
    <>
      {loading ? <Card><Loading label="Loading approvals" /></Card>
        : rows.map((row) => <ApprovalCard key={row.approval.id} row={row} waiting={waitingFor(row)} zone={zone} canDecide={canDecide} still={still} />)}
      {failed ? <ErrorNote error={failed.error} retry={() => void Promise.all(reads.filter((r) => r.isError).map((r) => r.refetch()))} /> : null}
      <Btn variant="secondary" label="Open Approvals" onPress={() => router.navigate("/approvals")} />
    </>
  );
}

const span = (b: BookingSummary, zone: string) => zonedDateKey(b.startsAt, zone) === zonedDateKey(b.endsAt, zone)
  ? `${when(b.startsAt, zone)} to ${formatTime(b.endsAt, zone)}` : formatRange(b.startsAt, b.endsAt, zone);
const Booking = ({ booking: b, zone, name }: { booking: BookingSummary; zone: string; name: string }) => (
  <View accessible style={{ paddingVertical: SPACE[2], gap: 2 }}>
    <Txt weight={700}>{name}</Txt><Txt type="ui" weight={400} tone="muted" style={{ fontVariant: ["tabular-nums"] }}>{span(b, zone)}</Txt>
  </View>
);
function Bookings({ card }: Of<"bookings">) {
  const { zone } = useZone();
  return (
    <Card>
      {card.bookings.map((b, i) => <Fragment key={b.id}>{i > 0 ? <Divider /> : null}<Booking booking={b} zone={zone} name={b.customer?.name ?? "No name on file"} /></Fragment>)}
      {card.more ? <Txt type="meta" tone="muted" style={{ marginTop: SPACE[2] }}>There are more. The calendar on the web shows all of them.</Txt> : null}
    </Card>
  );
}

function Customer({ card: c }: Of<"customer">) {
  const { zone } = useZone();
  return (
    <Card style={{ gap: SPACE[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE[3] }}>
        <Avatar name={c.name} size={56} />
        <View style={{ flex: 1, gap: 2 }}>
          <Txt type="card-title">{c.name}</Txt>
          <Txt type="ui" weight={400} tone="muted" selectable>{c.email ?? "No email on file"}</Txt>
          <Txt type="ui" weight={400} tone="muted" selectable>{formatPhone(c.phone) ?? "No phone on file"}</Txt>
        </View>
      </View>
      {c.nextBooking ? <><Divider /><Booking booking={c.nextBooking} zone={zone} name="Next booking" /></> : null}
      {c.threadId === null ? null : <Btn variant="secondary" label="Open conversation" onPress={() => openThread(c.threadId!)} />}
    </Card>
  );
}

function Agents({ card }: Of<"agents">) {
  const { tap, busy, companion, zone } = useTurn(), resume = useResumeAgents();
  return (
    <Card style={{ gap: SPACE[3], alignItems: "flex-start" }}>
      <Badge tone={card.stopped ? "warn" : "success"}>{card.stopped ? "Stopped" : "Running"}</Badge>
      {card.since ? <Txt tone="muted">Stopped {when(card.since, zone)}.</Txt> : null}
      {resume.isError ? <ErrorNote error={resume.error} retry={() => tap({ kind: "agents" })} /> : null}
      {card.canStop ? <Btn variant="secondary" label="Stop all agents" busyLabel="Stopping…" busy={busy} onPress={() => tap({ kind: "stop_agents" })} /> : null}
      {card.canResume ? <Btn label="Resume agents" busyLabel="Resuming…" busy={resume.isPending} disabled={busy}
        hint={card.heldCount > 0 ? "Held messages stay held until you decide each one on the web" : undefined}
        onPress={() => void companion.after(() => resume.mutateAsync(card.revision), { intent: { kind: "agents" } }, zone)} /> : null}
    </Card>
  );
}

/** CP-6: true for a minute after the draft was saved. */
function useUndoTime() {
  const until = undoUntil(useCompanion()), [now, setNow] = useState(() => Date.now()), left = until - now;
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), left);
    return () => clearTimeout(timer);
  }, [left]);
  return left > 0;
}
function Draft({ card: d }: Of<"draft">) {
  const { tap, busy } = useTurn(), { c } = useTheme(), inTime = useUndoTime(), canDecide = useCan("approve");
  return (
    <Card style={{ gap: SPACE[3] }}>
      <View style={{ gap: 2 }}><Txt type="meta" tone="muted">To</Txt><Txt weight={700}>{d.name}</Txt></View>
      <View style={{ padding: SPACE[3], gap: SPACE[2], borderRadius: RADIUS.md, backgroundColor: c.inset }}>
        <Txt type="ui" weight={700}>{d.subject}</Txt><Txt>{d.body}</Txt>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE[2] }}>
        {d.threadId === null ? null : <Btn style={{ flexGrow: 1 }} variant={d.waiting && canDecide ? "primary" : "secondary"} label={d.waiting && canDecide ? "Review and approve" : "Open conversation"} onPress={() => openThread(d.threadId!)} />}
        {d.canUndo && inTime ? <Btn style={{ flexGrow: 1 }} variant="secondary" label="Undo" busyLabel="Undoing…" busy={busy} hint="Discards this reply" onPress={() => tap({ kind: "undo_draft", replyId: d.replyId })} /> : null}
      </View>
    </Card>
  );
}

function Choice({ card }: Of<"choice">) {
  const { tap, busy } = useTurn(), { c } = useTheme();
  return (
    <Card style={{ gap: SPACE[2] }}>
      {card.body === null ? null : <View style={{ padding: SPACE[3], borderRadius: RADIUS.md, backgroundColor: c.inset }}><Txt>{card.body}</Txt></View>}
      {card.choices.map((choice, i) => <Btn key={i} variant="secondary" label={choice.label} disabled={busy} onPress={() => tap(choice.intent)}
        {...(choice.intent.kind === "draft_reply" ? { hint: "Saves the reply as a draft for this customer" } : {})} />)}
    </Card>
  );
}
