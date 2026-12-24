"use client";

import { Trash } from "@phosphor-icons/react";
import { CUSTOMER_ERASURE_WAIT_HOURS, type CustomerErasureState } from "@zs/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/states";
import { plural } from "@/lib/plural";
import { useContactErasure, useKeys } from "@/lib/queries";
import { DELETE_DATA, useCan } from "@/lib/session";
import { CUSTOMER_NOTICE, ErasureNotice } from "../account/erasure-notice";
import { ActionDialog, useIntentMutation, useWriteEnv } from "../account/shared";
import { focusId, MUTED_CLS, TitledCard } from "./shared";

const HOURS = CUSTOMER_ERASURE_WAIT_HOURS;
/** DR-9, DR-10 and the known limits: what the owner has to know before the customer is gone. */
export const deleteCustomerFacts = (upcoming: number) => [
  "Their name, email, phone number, messages, calls and notes are deleted. After that nobody can bring them back.",
  ...(upcoming > 0 ? [`${plural(upcoming, "upcoming appointment stays", "upcoming appointments stay")} in your calendar. Afterwards nobody can tell the `
    + "customer about a change, so cancel first what you will not keep."] : []),
  "Deals and past appointments stay, and say “Deleted customer”.",
  "If they said stop, or ever got marketing from you, their address stays on your do-not-contact list. If they agreed to a text after a call, the proof stays.",
  "Words about them elsewhere are not found, such as in your company facts, in another customer's notes or on your website. Look for those yourself.",
];

export function CustomerErasureNotice({ contactId, name }: { contactId: string; name: string | null }) {
  const [state, { keys }, who] = [useContactErasure(contactId).data, useKeys(), name ?? "This customer"];
  return <ErasureNotice id={CUSTOMER_NOTICE} state={state} queryKey={keys.contactErasure(contactId)} words={{
    planned: (when) => <>{who} will be deleted on {when}.</>, running: `${who} is being deleted now. This cannot be taken back.`,
    keep: "Keep customer", kept: `${who} stays. Nothing was deleted.`,
  }} />;
}

/** Only for an owner, while the server has deletions switched on and none is open. */
export function DeleteCustomer({ contactId, name }: { contactId: string; name: string | null }) {
  const owner = useCan(DELETE_DATA), { data, refetch } = useContactErasure(contactId);
  // An open request takes the card away with its dialog and its key. So once that was taken back, the next one is a new request, and nothing opens by itself.
  return owner && data && !data.request ? <AskToDelete contactId={contactId} name={name} upcoming={data.upcomingBookings} onOpen={() => { void refetch(); }} /> : null;
}

function AskToDelete({ contactId, name, upcoming, onOpen }: { contactId: string; name: string | null; upcoming: number; onOpen: () => void }) {
  const { api, qc, keys } = useWriteEnv(), [open, setOpen] = useState(false), key = keys.contactErasure(contactId);
  const ask = useIntentMutation({
    run: (id: string, options) => api.requestCustomerErasure(id, options), invalidate: () => [key], failOffline: true,
    onSuccess: (request) => { qc.setQueryData<CustomerErasureState | null>(key, (state) => state && { ...state, request }); },
  });
  return (
    <TitledCard id="delete-customer-title" title="Delete customer">
      <p className={MUTED_CLS}>Deletes their details, messages and calls, {HOURS} hours after you confirm.</p>
      <Button variant="danger-outline" className="mt-4" onClick={() => { ask.reset(); onOpen(); setOpen(true); }}>
        <Trash aria-hidden />Delete customer</Button>
      <ActionDialog open={open} onOpenChange={setOpen} title={`Delete ${name ?? "this customer"}?`}
        description={`This happens ${HOURS} hours after you confirm. Until then any owner can take it back on this page.`}
        bullets={deleteCustomerFacts(upcoming)} listTestId="delete-customer-facts"
        error={ask.isError ? <ErrorNote error={ask.error} /> : null} cancelLabel="Keep customer" confirmLabel="Delete customer" busyLabel="Asking"
        busy={ask.isPending} onConfirm={() => ask.mutate(contactId)}
        onCloseAutoFocus={(event) => {
          // Asked for here, or by another owner while this was open: go to the date and the way back.
          if (qc.getQueryData<CustomerErasureState | null>(key)?.request) { event.preventDefault(); focusId(CUSTOMER_NOTICE); }
        }} />
    </TitledCard>
  );
}
