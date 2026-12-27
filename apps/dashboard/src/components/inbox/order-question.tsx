"use client";

/** Order replies in a conversation, and the one-time code for a customer who ordered with another address (connections.md C-45, C-46). */
import { formatDay, formatTime, ORDER_CODE, ORDER_QUESTION, orderOutcome, readOrderCode, readOrderNumber } from "@zs/client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ActionButton, NoticeStrip, useIntentMutation } from "@/components/account/shared";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import type { OrderReplyDraft, SentOrderCode } from "@/lib/api/types";
import { useApi } from "@/lib/api/react";
import { useDisplayZone, useKeys, useOrderRepliesOffer } from "@/lib/queries";
import { useCan } from "@/lib/session";

export function OrderQuestion({ contactId }: { contactId: string }) {
  const [api, { keys }, zone, owner] = [useApi(), useKeys(), useDisplayZone(), useCan("approve")];
  const [field, codeField, asking, codeBefore] = [useRef<HTMLInputElement>(null), useRef<HTMLInputElement>(null), useRef(false), useRef<string | null>(null)];
  const offer = useOrderRepliesOffer(contactId, useCan("inbox.drafts")), open = offer?.codes?.open ?? null;
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false);
  // Digits belong to the code they were typed for: a newer code starts empty.
  const [typed, setTyped] = useState({ codeId: "", text: "", invalid: false }), code = typed.codeId === open?.codeId ? typed : null;
  const invalidate = () => [keys.inboxAll, keys.approvals, keys.approvalCount, keys.approvalDesk];
  const look = useIntentMutation<string, OrderReplyDraft>({
    run: (orderNumber, opt) => api.draftOrderReply({ contactId, orderNumber }, opt), invalidate,
    // A number that was typed while this one was looked up is the next question: it stays.
    onSuccess: (_r, asked) => setText((now) => readOrderNumber(now) === asked ? "" : now),
  });
  // `replaces` makes a new code a new request, also when the answer about the one it replaces was lost.
  const send = useIntentMutation<{ orderNumber: string; replaces: string }, SentOrderCode>({
    run: ({ orderNumber }, opt) => api.sendOrderCode({ contactId, orderNumber }, opt), invalidate });
  const check = useIntentMutation<{ orderNumber: string; codeId: string; code: string }, OrderReplyDraft>({
    run: (i, opt) => api.draftOrderReply({ contactId, ...i }, opt), invalidate });
  const busy = look.isPending || send.isPending || check.isPending;
  const openId = open?.codeId ?? "", sending = send.isPending;
  // The button that sent the code can go with the answer: the place for the new code takes the focus. By then the offer was read again.
  useEffect(() => {
    if (sending || codeBefore.current === null) return;
    if (openId && openId !== codeBefore.current) codeField.current?.focus();
    codeBefore.current = null;
  }, [openId, sending]);
  const heading = useRef<HTMLHeadingElement>(null), ended = !offer && !busy;
  // The fields go when the offer ends. A focus that was in them goes to what was said, not to the top of the page.
  useEffect(() => { if (ended && document.activeElement === document.body) heading.current?.focus({ preventScroll: true }); }, [ended]);
  if (!offer && look.isIdle && send.isIdle && check.isIdle) return null;

  const done = { onSettled: () => { asking.current = false; } }; // The ref: a second Enter comes before the next render.
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (asking.current) return;
    send.reset(); check.reset();
    const orderNumber = readOrderNumber(text);
    if (orderNumber === null) { look.reset(); setInvalid(true); field.current?.focus(); return; }
    asking.current = true;
    look.mutate(orderNumber, done);
  };
  const sendCode = (orderNumber: string) => {
    if (asking.current) return;
    asking.current = true;
    codeBefore.current = openId;
    check.reset();
    // A send that just failed is tried again as it was; the shop is asked again for the same code.
    send.mutate(send.isError && send.variables.orderNumber === orderNumber ? send.variables
      : { orderNumber, replaces: open?.orderNumber === orderNumber ? openId : "" }, done);
  };
  const checkCode = (e: FormEvent) => {
    e.preventDefault();
    if (asking.current || !open) return;
    const digits = readOrderCode(code?.text ?? "");
    if (digits === null) {
      check.reset(); setTyped({ codeId: open.codeId, text: code?.text ?? "", invalid: true }); codeField.current?.focus(); return;
    }
    asking.current = true;
    send.reset();
    check.mutate({ orderNumber: open.orderNumber, codeId: open.codeId, code: digits }, {
      ...done, onSuccess: () => { if (look.variables === open.orderNumber) look.reset(); field.current?.focus({ preventScroll: true }); } }); // The place for the code goes: focus must not.
  };

  const missed = look.isSuccess && !look.data.matched ? look.variables : null;
  const outcome = look.isSuccess ? orderOutcome(look.variables, look.data.matched) : null;
  // Another owner can send a code meanwhile: what is said stays with the code and the number that it is about.
  const [checkHere, sendHere] = [check.variables?.codeId === openId, send.variables?.orderNumber === open?.orderNumber];
  const codeError = checkHere && check.error || sendHere && send.error || null, otherError = codeError ? null : check.error ?? send.error;
  const sentHere = send.isSuccess && send.data.codeId === openId;
  const said = <>
    {look.isError ? <ErrorNote error={look.error} /> : null}
    {outcome ? <NoticeStrip tone={outcome.tone} role="status" testId="order-outcome">{outcome.message}</NoticeStrip> : null}
    {check.isSuccess ? <NoticeStrip tone="info" role="status" testId="order-outcome">{ORDER_CODE.confirmed(check.variables.orderNumber)}</NoticeStrip> : null}
    {send.isSuccess && !sentHere ? <NoticeStrip tone="info" role="status" testId="order-outcome">{ORDER_CODE.sent(send.variables.orderNumber)}</NoticeStrip> : null}
    {otherError ? <ErrorNote error={otherError} /> : null}
  </>;
  const title = <h2 ref={heading} tabIndex={-1} id="order-question-title" className="outline-none text-lg leading-6 font-bold tracking-[-0.015em] text-fg">{ORDER_QUESTION.title}</h2>;
  // The offer can end with the answer, as when the shop was disconnected. What was said stays, or the card would go without a word.
  if (ended) return (
    <section aria-labelledby="order-question-title" className="card space-y-3 p-4 lg:px-5" data-testid="order-question">{title}{said}</section>);
  return (
    <section aria-labelledby="order-question-title" className="card space-y-3 p-4 lg:px-5" data-testid="order-question">
      <form onSubmit={submit} noValidate className="space-y-3">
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
          <ActionButton type="submit" variant="secondary" busy={look.isPending} disabled={busy} label={ORDER_QUESTION.submit} busyLabel={ORDER_QUESTION.busy} />
        </div>
        {invalid ? <p id="order-number-error" role="alert" className="text-sm text-danger">{ORDER_QUESTION.missing}</p> : null}
      </form>
      {said}
      {offer?.codes && owner && missed && missed !== open?.orderNumber ? (
        <div className="space-y-3 rounded-md bg-inset p-3" data-testid="order-code-offer">
          <p className="text-sm text-fg-2">{ORDER_CODE.offer}</p>
          <ActionButton variant="secondary" busy={send.isPending && send.variables.orderNumber === missed} disabled={busy} label={ORDER_CODE.send}
            busyLabel={ORDER_CODE.sending} onClick={() => sendCode(missed)} />
        </div>
      ) : null}
      {open ? (
        <form onSubmit={checkCode} noValidate className="space-y-3 rounded-md bg-inset p-3" data-testid="order-code">
          {sentHere ? <p role="status" className="text-sm font-semibold break-words text-fg">{ORDER_CODE.sent(send.variables.orderNumber)}</p> : null}
          <div>
            <Label htmlFor="order-code" className="break-words">{ORDER_CODE.label(open.orderNumber)}</Label>
            {/* The code is the customer's: the browser must not offer one that was sent to this member. */}
            <Input ref={codeField} id="order-code" value={code?.text ?? ""} maxLength={32} inputMode="numeric" autoComplete="off" spellCheck={false}
              aria-invalid={code?.invalid || undefined} aria-describedby={code?.invalid ? "order-code-error order-code-help" : codeError ? "order-code-refused order-code-help" : "order-code-help"}
              onChange={(e) => setTyped({ codeId: open.codeId, text: e.target.value, invalid: false })} />
            {code?.invalid ? <p id="order-code-error" role="alert" className="mt-1 text-sm text-danger">{ORDER_CODE.missing}</p> : null}
            <p id="order-code-help" className="mt-1 text-sm text-fg-2">
              {ORDER_CODE.help(`${formatDay(open.expiresAt, zone)}, ${formatTime(open.expiresAt, zone)}`)}</p>
          </div>
          {codeError ? <div id="order-code-refused"><ErrorNote error={codeError} /></div> : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <ActionButton type="submit" variant="secondary" busy={check.isPending} disabled={busy} label={ORDER_CODE.submit} busyLabel={ORDER_CODE.busy} />
            {owner ? <ActionButton variant="ghost" busy={send.isPending && sendHere} disabled={busy} label={ORDER_CODE.again} busyLabel={ORDER_CODE.sending}
              onClick={() => sendCode(open.orderNumber)} /> : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
