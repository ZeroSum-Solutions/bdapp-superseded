"use client";

/** Order replies in a conversation (connections.md C-45). */
import { ORDER_QUESTION, orderOutcome, readOrderNumber } from "@zs/client";
import { useRef, useState, type FormEvent } from "react";
import { ActionButton, NoticeStrip, useIntentMutation } from "@/components/account/shared";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import type { OrderReplyDraft } from "@/lib/api/types";
import { useApi } from "@/lib/api/react";
import { useKeys, useOrderRepliesOffered } from "@/lib/queries";
import { useCan } from "@/lib/session";

export function OrderQuestion({ contactId }: { contactId: string }) {
  const [api, { keys }, field, asking] = [useApi(), useKeys(), useRef<HTMLInputElement>(null), useRef(false)];
  const offered = useOrderRepliesOffered(contactId, useCan("inbox.drafts"));
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false);
  const look = useIntentMutation<string, OrderReplyDraft>({
    run: (orderNumber, opt) => api.draftOrderReply({ contactId, orderNumber }, opt), invalidate: () => [keys.inboxAll, keys.approvals, keys.approvalCount, keys.approvalDesk],
    // A number that was typed while this one was looked up is the next question: it stays.
    onSuccess: (_r, asked) => setText((now) => readOrderNumber(now) === asked ? "" : now),
  });
  if (!offered && look.isIdle) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (asking.current) return;
    const orderNumber = readOrderNumber(text);
    if (orderNumber === null) { look.reset(); setInvalid(true); field.current?.focus(); return; }
    asking.current = true; // A second Enter comes before the next render.
    look.mutate(orderNumber, { onSettled: () => { asking.current = false; } });
  };
  const outcome = look.isSuccess ? orderOutcome(look.variables, look.data.matched) : null;
  const said = <>
    {look.isError ? <ErrorNote error={look.error} /> : null}
    {outcome ? <NoticeStrip tone={outcome.tone} role="status" testId="order-outcome">{outcome.message}</NoticeStrip> : null}
  </>;
  const title = <h2 id="order-question-title" className="text-lg leading-6 font-bold tracking-[-0.015em] text-fg">{ORDER_QUESTION.title}</h2>;
  // The offer can end with the answer, as when the shop was disconnected. What was said stays, or the card would go without a word.
  if (!offered && !look.isPending) return (
    <section aria-labelledby="order-question-title" className="card space-y-3 p-4 lg:px-5" data-testid="order-question">{title}{said}</section>);
  return (
    <form aria-labelledby="order-question-title" className="card space-y-3 p-4 lg:px-5" onSubmit={submit} noValidate data-testid="order-question">
      <div>
        {title}
        <p id="order-number-help" className="mt-1 text-sm text-muted">{ORDER_QUESTION.help}</p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Label htmlFor="order-number">{ORDER_QUESTION.label}</Label>
          <Input ref={field} id="order-number" value={text} maxLength={80} autoComplete="off" autoCapitalize="characters" spellCheck={false}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? "order-number-error order-number-help" : "order-number-help"}
            onChange={(e) => { setText(e.target.value); setInvalid(false); }} />
        </div>
        <ActionButton type="submit" variant="secondary" busy={look.isPending} label={ORDER_QUESTION.submit} busyLabel={ORDER_QUESTION.busy} />
      </div>
      {invalid ? <p id="order-number-error" role="alert" className="text-sm text-danger">{ORDER_QUESTION.missing}</p> : null}
      {said}
    </form>
  );
}
