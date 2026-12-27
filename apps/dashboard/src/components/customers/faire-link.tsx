"use client";

/** The owner's link from a customer to a Faire retailer (connections.md C-44, C-45). */
import { ORDER_QUESTION, readOrderNumber } from "@zs/client";
import { FAIRE_TOOLKIT, type BuyerLink } from "@zs/contracts";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { ActionButton, ActionDialog } from "@/components/account/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/states";
import { isApiError } from "@/lib/api";
import type { BuyerLinkPreview } from "@/lib/api/types";
import { isDefinitive } from "@/lib/intent-key";
import { useBuyerLink, useDisplayZone, useManagedConnections } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { MUTED_CLS, Notice, TextField, TitledCard, useEnv, useIntentMutation } from "./shared";

type Shown = BuyerLinkPreview & { orderNumber: string };
const day = (iso: string, zone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "long", day: "numeric" }).format(new Date(iso));

/** Set when the owner made or ended the link: the part that replaces the one they used takes the focus. */
type Moved = RefObject<boolean>;
const useTakeFocus = (moved: Moved, target: RefObject<HTMLElement | null>) => useEffect(() => {
  if (!moved.current) return;
  moved.current = false;
  // After the dialog, which gives the focus back to a button that is gone.
  const frame = requestAnimationFrame(() => target.current?.focus());
  return () => cancelAnimationFrame(frame);
}, [moved, target]);

function EndLink({ link, contactId, onEnded, variant = "secondary" }: { variant?: "secondary" | "ghost"; link: BuyerLink; contactId: string; onEnded: (ended: boolean) => unknown }) {
  const { api, toast } = useEnv(), [open, setOpen] = useState(false), expired = link.status === "expired";
  const end = useIntentMutation({
    fn: (_: void, req) => api.endBuyerLink(contactId, link.id, req), intentOf: () => ({ contactId, link: link.id }),
    onSuccess: () => { setOpen(false); toast("Link ended.", "info"); return onEnded(true); },
    onError: (error) => { if (isApiError(error, "not_found")) void onEnded(false); },
  });
  return <>
    <Button type="button" variant={variant} onClick={() => { end.reset(); setOpen(true); }}>End link</Button>
    <ActionDialog open={open} onOpenChange={setOpen} title={`End the link to ${link.buyer.name}?`}
      description={expired ? "The link is past its 12 months and is no longer used for this customer."
        : "Faire orders of this retailer can then no longer be answered for this customer."}
      bullets={["Replies drafted through this link are withdrawn, also approved ones that were not sent yet.", "You can link them again at any time."]}
      error={end.isError ? <ErrorNote error={end.error} /> : null} cancelLabel="Keep link" confirmLabel="End link" busyLabel="Ending…"
      busy={end.isPending} onConfirm={() => end.run()} />
  </>;
}

function LinkForm({ contactId, expired, moved, onChanged }: {
  contactId: string; expired: BuyerLink | null; moved: Moved; onChanged: (byOwner: boolean) => unknown;
}) {
  const { api } = useEnv(), zone = useDisplayZone(), question = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  useTakeFocus(moved, field);
  const [text, setText] = useState(""), [invalid, setInvalid] = useState(false), [shown, setShown] = useState<Shown | null>(null);
  // The field is only there once the question is gone, so the focus moves after that render, not on the next frame.
  const returning = useRef(false), toField = () => { returning.current = true; setShown(null); };
  const find = useIntentMutation({
    fn: async (orderNumber: string): Promise<Shown> => ({ orderNumber, ...await api.previewBuyerLink(contactId, orderNumber) }),
    onSuccess: setShown,
  });
  const confirm = useIntentMutation({
    fn: ({ orderNumber, buyer, email }: Shown, req) => api.createBuyerLink(contactId, { orderNumber, buyerId: buyer.id, email }, req),
    intentOf: ({ orderNumber, buyer, email }) => ({ contactId, orderNumber, buyerId: buyer.id, email }), onSuccess: () => onChanged(true),
    // What the owner said yes to is no longer so: they look again. A lost answer keeps the question, for a retry with the same key.
    onError: (error) => { if (isDefinitive(error)) { toField(); void onChanged(false); } },
  });
  useEffect(() => {
    if (shown) question.current?.focus();
    else if (returning.current) { returning.current = false; field.current?.focus(); }
  }, [shown]);
  const back = () => { confirm.reset(); toField(); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (find.isPending) return;
    const orderNumber = readOrderNumber(text);
    confirm.reset();
    if (orderNumber === null) { find.reset(); setInvalid(true); field.current?.focus(); return; }
    find.run(orderNumber);
  };
  if (shown) return (
    <div className="space-y-3">
      <div ref={question} role="group" tabIndex={-1} aria-labelledby="faire-link-question" aria-describedby="faire-link-scope"
        className="space-y-1 rounded-md bg-inset p-3 outline-none" data-testid="faire-link-facts">
        <p id="faire-link-question" className="text-body font-bold break-words text-fg">Is this customer {shown.buyer.name}?</p>
        <p id="faire-link-scope" className="text-sm break-words text-fg-2">Order {shown.orderNumber} was placed by {shown.buyer.name}. If you link them, questions from{" "}
          <span className="font-semibold text-fg">{shown.email}</span> about any of this retailer&apos;s Faire orders get the order&apos;s details.</p>
      </div>
      {confirm.isError ? <ErrorNote error={confirm.error} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" disabled={confirm.isPending} onClick={back}>Not them</Button>
        <ActionButton busy={confirm.isPending} label="Link retailer" busyLabel="Linking…" onClick={() => confirm.run(shown)} />
      </div>
    </div>
  );
  return (
    <form className="space-y-3" onSubmit={submit} noValidate>
      {expired ? <p className={`break-words ${MUTED_CLS}`}>The link to {expired.buyer.name} ended on {day(expired.expiresAt, zone)}, after 12 months.
        Enter one of their Faire orders to link them again.</p>
        : <p className={MUTED_CLS}>Faire does not share a buyer&apos;s email address. Enter one of this customer&apos;s Faire orders, and we show you which retailer
          placed it.</p>}
      <TextField ref={field} id="faire-order" label={ORDER_QUESTION.label} value={text} maxLength={80} autoComplete="off" autoCapitalize="characters"
        spellCheck={false} invalid={invalid} error={invalid ? ORDER_QUESTION.missing : undefined}
        onChange={(e) => { setText(e.target.value); setInvalid(false); }} />
      {find.isError ? <ErrorNote error={find.error} /> : confirm.isError ? <ErrorNote error={confirm.error} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {expired ? <EndLink variant="ghost" link={expired} contactId={contactId} onEnded={onChanged} /> : null}
        <ActionButton type="submit" variant="secondary" busy={find.isPending} label="Find retailer" busyLabel="Looking up…" />
      </div>
    </form>
  );
}

function Linked({ link, contactId, moved, onEnded }: { link: BuyerLink; contactId: string; moved: Moved; onEnded: (ended: boolean) => unknown }) {
  const zone = useDisplayZone(), name = useRef<HTMLParagraphElement>(null);
  useTakeFocus(moved, name);
  return (
    <div className="space-y-3">
      <div><p ref={name} tabIndex={-1} className="text-body font-bold break-words text-fg outline-none">{link.buyer.name}</p>
        <p className="mt-1 text-sm break-words text-fg-2">Linked to {link.email} until {day(link.expiresAt, zone)}.</p></div>
      {link.status === "address_changed" ? <Notice tone="warn" testId="faire-link-stale">
        <p>This customer&apos;s email address changed, so the link no longer counts. End it, then link them again at the new address.</p></Notice>
        : <p className={MUTED_CLS}>Questions from that address about this retailer&apos;s Faire orders can be answered in the inbox.</p>}
      <div className="flex justify-end"><EndLink link={link} contactId={contactId} onEnded={onEnded} /></div>
    </div>
  );
}

export function FaireLink({ contactId }: { contactId: string }) {
  const { inv, keys } = useEnv(), owner = useCan("integrations"), read = useBuyerLink(contactId, owner), moved = useRef(false);
  const shops = useManagedConnections(owner && read.isSuccess), link = read.data?.link ?? null;
  const connected = shops.data?.some((c) => c.toolkit === FAIRE_TOOLKIT && (c.status === "active" || c.status === "reauthorize")) ?? false;
  // A refusal takes what was read before off the screen. A read that only got lost does not: a question may be open here.
  if (!owner || !read.data || (read.isError && isDefinitive(read.error)) || (!link && !connected)) return null;
  const changed = (byOwner: boolean) => {
    moved.current = byOwner;
    return inv(keys.buyerLink(contactId), keys.managedConnections, keys.inboxAll, keys.approvals, keys.approvalCount, keys.approvalDesk);
  };
  return (
    <TitledCard id="faire-link-title" title="Faire retailer" testId="faire-link" action={
      link?.status === "active" ? <Badge tone="success">Linked</Badge> : link?.status === "expired" ? <Badge>Expired</Badge>
        : link ? <Badge tone="warn">Not in use</Badge> : null}>
      {link && link.status !== "expired" ? <Linked key={link.id} link={link} contactId={contactId} moved={moved} onEnded={changed} />
        : <LinkForm key={link?.id ?? "none"} contactId={contactId} expired={link} moved={moved} onChanged={changed} />}
    </TitledCard>
  );
}
