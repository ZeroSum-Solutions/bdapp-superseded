import { formatPhone, isApiError } from "@zs/client";
import { MAX_REPLY_LENGTH, MAX_SUBJECT_LENGTH, type EmailEntry, type ReplyEntry, type ReplyStatus, type RequestEntry, type ThreadDetail } from "@zs/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useLocalSearchParams } from "expo-router";
import { useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Platform, useWindowDimensions, View } from "react-native";
import { useCan, useMe, useReplyStep, useThread, useZone } from "../../../data/app";
import { UPDATE_TEXT } from "../../../lib/desk";
import { stepNotice } from "../../../lib/thread";
import { Avatar, Badge, Btn, Card, ErrorNote, Field, Loading, Notice, Screen, Tray, Txt, useTheme, when, type Tone } from "../../../ui/kit";
import { OrderQuestion } from "../../../ui/order-question";
import { ThreadBadges } from "../../../ui/thread-badges";
import { useToast } from "../../../ui/toast";
import { RADIUS, SPACE } from "../../../ui/theme";

const STATUS: Record<ReplyStatus, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" }, approved: { label: "Approved and queued", tone: "info" }, sent: { label: "Sent", tone: "success" },
  failed: { label: "Failed", tone: "danger" }, discarded: { label: "Discarded", tone: "neutral" },
};
const ORDER_ADDRESS = "This reply can go only to the address the order was placed from. Add that address to the customer record to approve it.";
const LOOK_UP_AGAIN = "It can go only to the address the order was placed from. For a new reply, the order must be looked up again.";

function Incoming({ head, footer, children }: { head: string; footer: string; children: ReactNode }) {
  const { c } = useTheme();
  return (
    <View style={{ alignItems: "flex-start", gap: 6 }}>
      <View style={{ maxWidth: "92%", padding: SPACE[4], gap: 4, borderRadius: RADIUS.lg, borderTopLeftRadius: 6, backgroundColor: c.tray }}>
        <Txt type="meta" weight={700} tone="fg-2">{head}</Txt>{children}
      </View>
      <Txt type="meta" weight={600} tone="meta">{footer}</Txt>
    </View>
  );
}
const Request = ({ entry: e, zone }: { entry: RequestEntry; zone: string }) => (
  <Incoming head={`Website request · ${e.channel === "widget" ? "Website widget" : "Booking page"}`} footer={`${e.name}, ${when(e.at, zone)}`}>
    {e.notes ? <Txt>{e.notes}</Txt> : <Txt tone="muted">No message with this request.</Txt>}
    {e.booking ? <Txt weight={700} tone="accent-ink">Booked an appointment for {when(e.booking.startsAt, zone)}</Txt> : null}
  </Incoming>
);
const Email = ({ entry: e, zone }: { entry: EmailEntry; zone: string }) => (
  <Incoming head="Email" footer={`${e.fromName ?? e.fromAddress}, ${when(e.at, zone)}`}>
    {e.subject ? <Txt weight={700}>{e.subject}</Txt> : <Txt tone="muted">No subject</Txt>}
    {e.contentPending ? <Txt tone="muted">The message text is not shown yet.</Txt> : null}
  </Incoming>
);

type Step = ReturnType<typeof useReplyStep>;
function Reply({ entry, thread, whole, zone, step, renew }: { entry: ReplyEntry; thread: ThreadDetail; whole: boolean; zone: string; step: Step; renew: () => void }) {
  const { c } = useTheme(), toast = useToast(), me = useMe().data, canApprove = useCan("approve"), canDiscard = useCan("inbox.drafts");
  const { reply: r } = entry, status = STATUS[r.status], { email } = thread;
  const name = (actor: typeof r.approvedBy) => actor?.userId === me?.userId ? "you" : actor?.email ?? "your team or an agent";
  const meta = [
    `Drafted by ${name(r.draftedBy)}, ${when(r.createdAt, zone)}`, r.approvedAt && `Approved by ${name(r.approvedBy)}, ${when(r.approvedAt, zone)}`,
    r.settledAt && `${r.status === "failed" ? "Delivery failed" : "Delivered"} ${when(r.settledAt, zone)}`,
    r.deliveryReason === "destination_changed" && "Not sent: the customer's address changed after approval.",
    r.deliveryReason === "destination_changed" && entry.addressLocked && LOOK_UP_AGAIN,
    r.deliveryReason === "agents_stopped" && "Not sent: your team stopped the agents before it went out.",
  ].filter((line) => typeof line === "string");
  // The server said that it is no draft any more; the thread on the screen may be older than that.
  const overtaken = step.isError && step.variables.kind !== "draft" && step.variables.replyId === r.id && isApiError(step.error, "conflict") && step.error.reason === "not_draft";
  const doing = step.isPending && step.variables.kind !== "draft" && step.variables.replyId === r.id ? step.variables.kind : null;
  const note = !canApprove ? "Waiting for an owner to approve it before it is queued to send." : !whole ? UPDATE_TEXT
    : email === null ? (entry.addressLocked ? ORDER_ADDRESS : "Add an email address to the customer record to approve it.") : `Approving queues it for delivery by email to ${email}.`;
  return (
    <View style={{ alignItems: "flex-end", gap: 6 }}>
      <View style={{ maxWidth: "92%", padding: SPACE[4], gap: 6, borderRadius: RADIUS.lg, borderTopRightRadius: 6, backgroundColor: c["accent-tint"] }}>
        <View style={{ alignSelf: "flex-start" }}><Badge tone={status.tone}>{status.label}</Badge></View>
        <Txt type="meta" weight={700} tone="fg-2">{r.subject}</Txt><Txt>{r.body}</Txt>
      </View>
      {meta.map((line) => <Txt key={line} type="meta" weight={600} tone="meta" style={{ textAlign: "right" }}>{line}</Txt>)}
      {r.status === "draft" && !overtaken ? (
        <View style={{ alignSelf: "stretch", gap: SPACE[2], marginTop: SPACE[1] }}>
          <Txt type="ui" tone="muted" style={{ textAlign: "right" }}>{note}</Txt>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: SPACE[2] }}>
            {canDiscard ? <Btn variant="secondary" label="Discard" busyLabel="Discarding…" busy={doing === "discard"} disabled={step.isPending}
              onPress={() => step.mutate({ kind: "discard", replyId: r.id }, { onSuccess: () => toast("Draft discarded."), onSettled: renew })} /> : null}
            {canApprove && whole && email !== null ? <Btn label="Approve and queue" busyLabel="Approving…" busy={doing === "approve"} disabled={step.isPending} hint={note}
              onPress={() => step.mutate({ kind: "approve", replyId: r.id, destination: email }, { onSuccess: () => toast("Approved. The reply is queued for delivery.") })} /> : null}
          </View>
        </View>
      ) : canApprove && whole && email !== null && !entry.addressLocked && r.status === "failed" && r.deliveryReason === "destination_changed" ? (
        <Btn variant="secondary" label="Draft again for the new address" busyLabel="Drafting…" busy={doing === "approve"} disabled={step.isPending}
          onPress={() => step.mutate({ kind: "approve", replyId: r.id, destination: email })} />
      ) : null}
    </View>
  );
}

function Composer({ thread, contactId, composition, renew }: { thread: ThreadDetail; contactId: string; composition: string; renew: () => void }) {
  const save = useReplyStep(), toast = useToast(), canApprove = useCan("approve");
  const [form, setForm] = useState({ subject: "", body: "" }), { subject, body } = form, [empty, setEmpty] = useState(false);
  const submit = () => {
    if (save.isPending) return;
    if (!body.trim()) { setEmpty(true); return; }
    const sent = form;
    save.mutate({ kind: "draft", composition, contactId, subject: subject.trim() || null, body: body.trim() }, {
      onSuccess: () => {
        renew();
        // What was changed while it was saving is the next reply: it stays whole.
        setForm((now) => now === sent ? { subject: "", body: "" } : now);
        toast(canApprove ? "Draft saved. Approve it to queue it for delivery." : "Draft saved. An owner approves it before it is queued to send.");
      },
    });
  };
  return (
    <Card style={{ gap: SPACE[4] }}>
      {thread.email === null ? <Notice tone="warn">This customer has no email address yet. You can draft a reply, but it can only be approved once their record has an email.</Notice> : null}
      <Field label={thread.drafts > 0 ? `Write another reply to ${thread.name}` : `Reply to ${thread.name}`} value={body} multiline maxLength={MAX_REPLY_LENGTH}
        error={empty ? "Write a reply first." : null} onChangeText={(v) => { setForm((f) => ({ ...f, body: v })); setEmpty(false); }} style={{ minHeight: 96, textAlignVertical: "top" }} />
      <Field label="Subject (optional)" value={subject} maxLength={MAX_SUBJECT_LENGTH} onChangeText={(v) => setForm((f) => ({ ...f, subject: v }))} help="Leave it empty to use “Message from” and your business name." />
      {save.isError ? <ErrorNote error={save.error} /> : null}
      <Txt type="meta" tone="meta">{canApprove ? "Saved as a draft first. You approve it before it is queued to send." : "Saved as a draft. An owner approves it before it is queued to send."}</Txt>
      <Btn label="Save draft" busyLabel="Saving…" busy={save.isPending} onPress={submit} />
    </Card>
  );
}

function Conversation({ thread: t, whole, zone }: { thread: ThreadDetail; whole: boolean; zone: string }) {
  const step = useReplyStep(), canDraft = useCan("inbox.drafts"), large = useWindowDimensions().fontScale > 1.5;
  const [composition, setComposition] = useState(randomUUID), renew = () => setComposition(randomUUID());
  const notice = step.isError && step.variables.kind !== "draft" ? stepNotice(step.error, t.entries, step.variables.replyId) : null;
  const rejected = t.entries.some((e) => e.type === "request" && e.status === "rejected");
  return (
    <Tray>
      <View style={{ flexDirection: large ? "column" : "row", gap: SPACE[3], padding: SPACE[2] }}>
        <Avatar name={t.name} size={56} />
        <View style={large ? undefined : { flex: 1 }}>
          <Txt type="card-title" weight={800} accessibilityRole="header">{t.name}</Txt>
          {[t.email, formatPhone(t.phone)].map((line) => line ? <Txt key={line} type="ui" weight={400} tone="muted" selectable>{line}</Txt> : null)}
          <ThreadBadges thread={t} />
        </View>
      </View>
      <Card style={{ gap: SPACE[5] }}>
        {t.olderEntries ? <Txt type="meta" tone="meta">Older messages are not shown. This shows the latest 200.</Txt> : null}
        {t.entries.map((e) => e.type === "request" ? <Request key={`r-${e.id}`} entry={e} zone={zone} /> : e.type === "email" ? <Email key={`e-${e.id}`} entry={e} zone={zone} />
          : <Reply key={`m-${e.reply.id}`} entry={e} thread={t} whole={whole} zone={zone} step={step} renew={renew} />)}
        {notice ? <Notice tone={notice.tone}>{notice.message}</Notice> : null}
      </Card>
      {t.kind === "customer" && t.contactId && canDraft ? <OrderQuestion contactId={t.contactId} composition={composition} /> : null}
      {t.kind === "customer" ? (t.contactId && canDraft ? <Composer thread={t} contactId={t.contactId} composition={composition} renew={renew} /> : null) : (
        <Card><Txt tone="fg-2">{t.kind === "sender" ? "This sender is not linked to a customer. Email from them shows here; replying to it is not available yet."
          : rejected ? "You kept this visitor apart from your customers. Replies go to customers, so there is nothing to reply to here."
          : "This website request is not linked to a customer yet. Review it in Customers on the web before replying: linking it moves it into that customer's thread."}</Txt></Card>
      )}
    </Tray>
  );
}

export default function Thread() {
  const { id } = useLocalSearchParams<{ id: string }>(), read = useThread(id), { zone } = useZone(), top = useHeaderHeight(), client = useQueryClient();
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={top}>
      <Screen testID="thread" dock={false} refresh={() => Promise.all([read.refetch(), client.invalidateQueries({ queryKey: ["order-replies"] })])}>
        {read.isError ? <ErrorNote error={read.error} retry={isApiError(read.error, "not_found") ? undefined : () => void read.refetch()} /> : null}
        {read.data ? <Conversation key={id} {...read.data} zone={zone} /> : read.isError ? null : <Tray><Card><Loading label="Loading conversation" rows={4} /></Card></Tray>}
      </Screen>
    </KeyboardAvoidingView>
  );
}
