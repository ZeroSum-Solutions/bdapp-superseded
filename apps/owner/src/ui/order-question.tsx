import { ORDER_QUESTION, orderOutcome, readOrderNumber } from "@zs/client";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useOrderQuestion, useOrderRepliesOffered } from "../data/app";
import { Btn, Card, ErrorNote, Field, Notice, Txt } from "./kit";
import { SPACE } from "./theme";

/** Order replies in a conversation (connections.md C-45). `composition` is the one that the reply composer has. */
export function OrderQuestion({ contactId, composition }: { contactId: string; composition: string }) {
  const offered = useOrderRepliesOffered(contactId), look = useOrderQuestion(), asking = useRef(false);
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false);
  const outcome = look.isSuccess ? orderOutcome(look.variables.orderNumber, look.data.matched) : null, said = outcome?.message;
  useEffect(() => { if (said) AccessibilityInfo.announceForAccessibility(said); }, [said]);
  if (!offered && look.isIdle) return null;
  const submit = () => {
    if (asking.current) return;
    const orderNumber = readOrderNumber(text);
    if (orderNumber === null) { look.reset(); setInvalid(true); AccessibilityInfo.announceForAccessibility(ORDER_QUESTION.missing); return; }
    // A number that was typed while this one was looked up is the next question: it stays.
    asking.current = true; // A second tap comes before the next render.
    look.mutate({ composition, contactId, orderNumber }, {
      onSuccess: () => setText((now) => now === text ? "" : now), onSettled: () => { asking.current = false; } });
  };
  // The offer can end with the answer, as when the shop was disconnected. What was said stays, or the card would go without a word.
  const form = offered || look.isPending;
  return (
    <Card testID="order-question" style={{ gap: SPACE[4] }}>
      <Txt type="card-title" accessibilityRole="header">{ORDER_QUESTION.title}</Txt>
      {form ? <Field label={ORDER_QUESTION.label} value={text} maxLength={80} autoCapitalize="characters" autoCorrect={false} autoComplete="off" returnKeyType="search"
        help={ORDER_QUESTION.help} error={invalid ? ORDER_QUESTION.missing : null} onChangeText={(v) => { setText(v); setInvalid(false); }} onSubmitEditing={submit} /> : null}
      {look.isError ? <ErrorNote error={look.error} /> : null}
      {outcome ? <Notice tone={outcome.tone}>{outcome.message}</Notice> : null}
      {form ? <Btn variant="secondary" label={ORDER_QUESTION.submit} busyLabel={ORDER_QUESTION.busy} busy={look.isPending} onPress={submit} /> : null}
    </Card>
  );
}
