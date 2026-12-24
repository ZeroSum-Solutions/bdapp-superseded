"use client";

import { DownloadSimple } from "@phosphor-icons/react";
import { BUSINESS_ERASURE_WAIT_HOURS, type BusinessErasureState, type ErasureCloseFirst } from "@zs/contracts";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import { isApiError } from "@/lib/api";
import { useBusinessErasure, useWallet } from "@/lib/queries";
import { DELETE_DATA, READ_BILLING, useCan, useIdentity } from "@/lib/session";
import { formatMinor } from "@/lib/utils";
import { focusId, isConflict, TextField } from "../customers/shared";
import { BUSINESS_NOTICE, ShownAt } from "./erasure-notice";
import { ActionButton, LINK_CLS, NoticeStrip, queryFallback, useIntentMutation, useWriteEnv } from "./shared";

export const DELETE_OWNER_ONLY = "Only an owner can delete this business.";
const CONFIRM_TITLE = "erase-confirm-title", DAYS = BUSINESS_ERASURE_WAIT_HOURS / 24, LIST = "list-disc space-y-2 pl-5 text-sm text-fg-2";
/** DR-14: where each is ended, so that it also ends at the other company. */
const OPEN: Readonly<Record<ErasureCloseFirst, { was: string; todo: string; href?: string; link?: string }>> = {
  plan: { was: "your plan", todo: "Your plan renews by itself. End it first.", href: "/account/plan", link: "Open Plan" },
  connection: { was: "your store", todo: "Your store is connected. Disconnect it first.", href: "/account/connections", link: "Open Connections" },
  calendar: { was: "your calendar", todo: "A Google Calendar is connected. Disconnect it first.", href: "/account/connections", link: "Open Connections" },
  mailbox: { was: "your outreach mailbox", todo: "An outreach mailbox is connected. Contact support to disconnect it." },
};

export function DeleteView() {
  const owner = useCan(DELETE_DATA), read = useBusinessErasure();
  return (
    <>
      <PageHeader title="Delete this business" description={`Everything your business keeps here is deleted, ${DAYS} days after you confirm.`} />
      {!owner ? <EmptyState title="Owners only">{DELETE_OWNER_ONLY}</EmptyState>
        : queryFallback(read, { label: "Checking what is still open" })
          ?? (read.data ? <DeletePanel state={read.data} />
            : <EmptyState title="Not switched on yet">You cannot delete a business here yet. Contact support to close your account.</EmptyState>)}
    </>
  );
}

function DeletePanel({ state: { request, closeFirst, stopped } }: { state: BusinessErasureState }) {
  const wallet = useWallet(useCan(READ_BILLING)).data, moved = useRef(false);
  useEffect(() => {
    // The answer took the form away, and the focus with it: go to the notice with the date and the way back, or to what is still open.
    if (!moved.current || !(request || closeFirst?.length)) return;
    moved.current = false; focusId(request ? BUSINESS_NOTICE : CONFIRM_TITLE);
  }, [request, closeFirst]);
  return (
    <div className="max-w-3xl">
      {stopped ? (
        <NoticeStrip tone="danger" testId="erasure-stopped" className="mb-4">
          The deletion stopped on <ShownAt at={stopped.at} />, and nothing was deleted, because this was open: {stopped.reasons.map((r) => OPEN[r].was).join(", ")}.
          Close it and ask again. A new week starts then.
        </NoticeStrip>
      ) : null}
      <div className="tray grid gap-1.5 lg:gap-2">
        <Card aria-labelledby="erase-before-title">
          <CardHeader><CardTitle id="erase-before-title">Before you delete</CardTitle></CardHeader>
          <ul className={LIST}>
            <li>Take a copy of your records. Nobody can bring them back afterwards.</li>
            {wallet?.balance === 0 ? null : (
              <li data-testid="erase-wallet">
                {wallet ? `Your wallet holds ${formatMinor(wallet.balance, wallet.currency.toUpperCase())}. It is` : "Money that is left in your wallet is"} lost
                with the business. If you want a refund, ask support for it first.
              </li>
            )}
            <li>Tell your customers. The deletion sends them no message, not even about planned appointments.</li>
          </ul>
          <Button asChild variant="secondary" className="mt-4">
            <Link href="/account/export"><DownloadSimple aria-hidden />Export your data</Link>
          </Button>
        </Card>
        <Card aria-labelledby="erase-stays-title">
          <CardHeader><div>
            <CardTitle id="erase-stays-title">What goes and what stays</CardTitle>
            <p className="text-sm text-muted">
              Customers, messages, bookings, files, your website and your agents go, and the sign-ins of your team, except of people who are in
              another business here. Until that day the business works as before. This stays:
            </p>
          </div></CardHeader>
          <ul className={LIST}>
            <li>A log of what was done and when, without the words.</li>
            <li>Plan, invoice and wallet records, for 7 years, for tax and disputes.</li>
            <li>Proof that a caller agreed to a text, for 4 years: the number, the words they heard and the time.</li>
            <li>Your accounts at other companies, which you close yourself, and a phone number from us, which support releases.</li>
          </ul>
        </Card>
        {request ? null : closeFirst?.length ? <CloseFirst open={closeFirst} /> : <Confirm onMove={() => { moved.current = true; }} />}
      </div>
    </div>
  );
}

const CloseFirst = ({ open }: { open: readonly ErasureCloseFirst[] }) => (
  <Card aria-labelledby={CONFIRM_TITLE} data-testid="erase-close-first">
    <CardHeader><div>
      <CardTitle id={CONFIRM_TITLE} tabIndex={-1} className="outline-none">Close these first</CardTitle>
      <p className="text-sm text-muted">Each goes on at another company until you end it. After that you can confirm here.</p>
    </div></CardHeader>
    <ul className="divide-y divide-border-soft">
      {open.map((kind) => (
        <li key={kind} className="flex flex-wrap items-center justify-between gap-x-4 py-1 text-sm text-fg-2">
          <span className="py-2">{OPEN[kind].todo}</span>
          {OPEN[kind].href ? <Link href={OPEN[kind].href} className={LINK_CLS}>{OPEN[kind].link}</Link> : null}
        </li>
      ))}
    </ul>
  </Card>
);

function Confirm({ onMove }: { onMove: () => void }) {
  const [{ api, qc, keys }, identity, id] = [useWriteEnv(), useIdentity(), useId()], [name, setName] = useState(""), [empty, setEmpty] = useState(false);
  const ask = useIntentMutation({
    run: (businessName: string, options) => api.requestBusinessErasure(businessName, options), invalidate: () => [keys.businessErasure], failOffline: true,
    onSuccess: (request) => {
      onMove();
      qc.setQueryData<BusinessErasureState | null>(keys.businessErasure, (state) => state && { ...state, request, stopped: null });
    },
    onError: (error) => {
      if (isConflict(error, "name_mismatch")) focusId(id);
      if (isConflict(error, "close_first")) onMove();
    },
  });
  const mismatch = isApiError(ask.error, "conflict") && ask.error.reason === "name_mismatch" ? ask.error.message : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault(); setEmpty(!name.trim());
    if (!name.trim()) focusId(id); else if (!ask.isPending) ask.mutate(name.trim());
  };
  return (
    <Card aria-labelledby={CONFIRM_TITLE}>
      <CardHeader><div>
        <CardTitle id={CONFIRM_TITLE} tabIndex={-1} className="outline-none">Confirm</CardTitle>
        <p className="text-sm text-muted">
          Every member sees the date from then on, and any owner can take it back in those {DAYS} days. After that nobody can.
        </p>
      </div></CardHeader>
      <form onSubmit={submit} noValidate className="space-y-4">
        {identity?.businessName ? (
          <p className="text-sm text-fg-2">The name of this business: <strong className="font-bold [overflow-wrap:anywhere] text-fg">{identity.businessName}</strong></p>
        ) : null}
        <TextField id={id} label="Type the name to confirm" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={200} value={name}
          onChange={(e) => { setName(e.target.value); setEmpty(false); if (ask.isError) ask.reset(); }}
          error={empty ? "Type the name of this business." : mismatch} />
        {ask.isError && !mismatch ? <ErrorNote error={ask.error} /> : null}
        <ActionButton type="submit" variant="danger" busy={ask.isPending} label="Delete this business" busyLabel="Asking" />
      </form>
    </Card>
  );
}
