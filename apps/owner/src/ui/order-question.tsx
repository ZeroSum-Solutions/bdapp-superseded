import { ORDER_CODE, ORDER_QUESTION, orderOutcome, readOrderCode, readOrderNumber } from "@zs/client";
import { useRef, useState } from "react";
import { AccessibilityInfo, View } from "react-native";
import { useCan, useOrderCodeCheck, useOrderCodeSend, useOrderQuestion, useOrderRepliesOffer, useZone } from "../data/app";
import { Btn, Card, ErrorNote, Field, Notice, Txt, useTheme, when } from "./kit";
import { RADIUS, SPACE } from "./theme";

/** Order replies in a conversation, and the one-time code for a customer who ordered with another address (connections.md C-45, C-46).
 *  `composition` is the one that the reply composer has. */
export function OrderQuestion({ contactId, composition }: { contactId: string; composition: string }) {
  const offer = useOrderRepliesOffer(contactId), owner = useCan("approve"), { zone } = useZone(), { c } = useTheme();
  const look = useOrderQuestion(), send = useOrderCodeSend(), check = useOrderCodeCheck(), asking = useRef(false);
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false), open = offer?.codes?.open ?? null;
  // Digits belong to the code they were typed for: a newer code starts empty.
  const [typed, setTyped] = useState({ codeId: "", text: "", invalid: false }), code = typed.codeId === open?.codeId ? typed : null;
  const outcome = check.isSuccess ? { tone: "info", message: ORDER_CODE.confirmed(check.variables.orderNumber) } as const
    : look.isSuccess ? orderOutcome(look.variables.orderNumber, look.data.matched) : null;
  const sent = send.isSuccess ? ORDER_CODE.sent(send.variables.orderNumber) : undefined, say = (message: string) => AccessibilityInfo.announceForAccessibility(message);
  if (!offer && look.isIdle && send.isIdle && check.isIdle) return null;

  const busy = look.isPending || send.isPending || check.isPending;
  const done = { onSettled: () => { asking.current = false; } }; // The ref: a second tap comes before the next render.
  const submit = () => {
    if (asking.current) return;
    send.reset(); check.reset();
    const orderNumber = readOrderNumber(text);
    if (orderNumber === null) { look.reset(); setInvalid(true); say(ORDER_QUESTION.missing); return; }
    asking.current = true;
    // A number that was typed while this one was looked up is the next question: it stays.
    look.mutate({ composition, contactId, orderNumber }, { ...done, onSuccess: ({ matched }) => {
      say(orderOutcome(orderNumber, matched).message); setText((now) => now === text ? "" : now); } });
  };
  const sendCode = (orderNumber: string) => {
    if (asking.current) return;
    asking.current = true;
    check.reset();
    // A send that just failed is tried again as it was; the shop is asked again for the same code.
    send.mutate(send.isError && send.variables.orderNumber === orderNumber ? send.variables
      : { contactId, orderNumber, replaces: open?.orderNumber === orderNumber ? open.codeId : "" }, { ...done, onSuccess: () => say(ORDER_CODE.sent(orderNumber)) });
  };
  const checkCode = () => {
    if (asking.current || !open) return;
    const digits = readOrderCode(code?.text ?? "");
    if (digits === null) {
      check.reset(); setTyped({ codeId: open.codeId, text: code?.text ?? "", invalid: true });
      say(ORDER_CODE.missing); return;
    }
    asking.current = true;
    send.reset();
    check.mutate({ contactId, orderNumber: open.orderNumber, codeId: open.codeId, code: digits }, { ...done, onSuccess: () => {
      say(ORDER_CODE.confirmed(open.orderNumber)); if (look.variables?.orderNumber === open.orderNumber) look.reset(); } });
  };

  // The offer can end with the answer, as when the shop was disconnected. What was said stays, or the card would go without a word.
  const form = offer !== null || busy, missed = look.isSuccess && !look.data.matched ? look.variables.orderNumber : null;
  // Another owner can send a code meanwhile: what is said stays with the code and the number that it is about.
  const checkHere = open !== null && check.variables?.codeId === open.codeId, sendHere = open !== null && send.variables?.orderNumber === open.orderNumber;
  const codeError = checkHere && check.error || sendHere && send.error || null, otherError = codeError ? null : check.error ?? send.error;
  const sentHere = open !== null && send.data?.codeId === open.codeId;
  const panel = { padding: SPACE[3], gap: SPACE[3], borderRadius: RADIUS.md, backgroundColor: c.inset };
  return (
    <Card testID="order-question" style={{ gap: SPACE[4] }}>
      <Txt type="card-title" accessibilityRole="header">{ORDER_QUESTION.title}</Txt>
      {form ? <Field label={ORDER_QUESTION.label} value={text} maxLength={80} autoCapitalize="characters" autoCorrect={false} autoComplete="off" returnKeyType="search"
        help={ORDER_QUESTION.help} error={invalid ? ORDER_QUESTION.missing : null} onChangeText={(v) => { setText(v); setInvalid(false); }} onSubmitEditing={submit} /> : null}
      {look.isError ? <ErrorNote error={look.error} /> : null}
      {outcome ? <Notice tone={outcome.tone}>{outcome.message}</Notice> : null}
      {sent && !sentHere ? <Notice tone="info">{sent}</Notice> : null}
      {otherError ? <ErrorNote error={otherError} /> : null}
      {form ? <Btn variant="secondary" label={ORDER_QUESTION.submit} busyLabel={ORDER_QUESTION.busy} busy={look.isPending} disabled={busy} onPress={submit} /> : null}
      {offer?.codes && owner && missed && missed !== open?.orderNumber ? (
        <View testID="order-code-offer" style={panel}>
          <Txt type="ui" tone="fg-2">{ORDER_CODE.offer}</Txt>
          <Btn variant="secondary" label={ORDER_CODE.send} busyLabel={ORDER_CODE.sending} busy={send.isPending && send.variables.orderNumber === missed} disabled={busy}
            onPress={() => sendCode(missed)} />
        </View>
      ) : null}
      {open ? (
        <View testID="order-code" style={panel}>
          {sent && sentHere ? <Txt type="ui" weight={700}>{sent}</Txt> : null}
          {/* The code is the customer's: the phone must not offer one that was sent to this member. */}
          <Field label={ORDER_CODE.label(open.orderNumber)} value={code?.text ?? ""} maxLength={32} keyboardType="number-pad" textContentType="none" autoComplete="off"
            returnKeyType="done" onSubmitEditing={checkCode}
            help={ORDER_CODE.help(when(open.expiresAt, zone))} error={code?.invalid ? ORDER_CODE.missing : null}
            onChangeText={(v) => setTyped({ codeId: open.codeId, text: v, invalid: false })} />
          {codeError ? <ErrorNote error={codeError} /> : null}
          <Btn variant="secondary" label={ORDER_CODE.submit} busyLabel={ORDER_CODE.busy} busy={check.isPending} disabled={busy} onPress={checkCode} />
          {owner ? <Btn variant="ghost" label={ORDER_CODE.again} busyLabel={ORDER_CODE.sending} busy={send.isPending && sendHere} disabled={busy} onPress={() => sendCode(open.orderNumber)} /> : null}
        </View>
      ) : null}
    </Card>
  );
}
