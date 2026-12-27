import { ORDER_QUESTION, orderOutcome, readOrderNumber } from "@zs/client";
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useOrderQuestion, useOrderRepliesOffered } from "../data/app";
import { Btn, Card, ErrorNote, Field, Notice, Txt } from "./kit";
import { SPACE } from "./theme";

/** Order replies in a conversation (connections.md C-45). `composition` is the one that the reply composer has. */
export function OrderQuestion({ contactId, composition }: { contactId: string; composition: string }) {
  const offered = useOrderRepliesOffered(contactId), look = useOrderQuestion();
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false);
  const outcome = look.isSuccess ? orderOutcome(look.variables.orderNumber, look.data.matched) : null, said = outcome?.message;
  useEffect(() => { if (said) AccessibilityInfo.announceForAccessibility(said); }, [said]);
  // A refusal such as "no store is connected" also ends the offer. It stays on the screen, or the card would go without a word.
  if (!offered && look.isIdle) return null;
  const submit = () => {
    if (look.isPending) return;
    const orderNumber = readOrderNumber(text);
    if (orderNumber === null) { look.reset(); setInvalid(true); return; }
    // A number that was typed while this one was looked up is the next question: it stays.
    look.mutate({ composition, contactId, orderNumber }, { onSuccess: () => setText((now) => now === text ? "" : now) });
  };
  return (
    <Card testID="order-question" style={{ gap: SPACE[4] }}>
      <Txt type="card-title" accessibilityRole="header">{ORDER_QUESTION.title}</Txt>
      <Field label={ORDER_QUESTION.label} value={text} maxLength={80} autoCapitalize="characters" autoCorrect={false} autoComplete="off" returnKeyType="search"
        help={ORDER_QUESTION.help} error={invalid ? ORDER_QUESTION.missing : null} onChangeText={(v) => { setText(v); setInvalid(false); }} onSubmitEditing={submit} />
      {look.isError ? <ErrorNote error={look.error} /> : null}
      {outcome ? <Notice tone={outcome.tone}>{outcome.message}</Notice> : null}
      <Btn variant="secondary" label={ORDER_QUESTION.submit} busyLabel={ORDER_QUESTION.busy} busy={look.isPending} onPress={submit} />
    </Card>
  );
}
