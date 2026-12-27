"use client";

import { ArrowsClockwise, Clock, EnvelopeSimple, Handshake, Package, Plug, Plugs, ShoppingBag } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState, type RefObject } from "react";
import { READ_SCOPE_DISCLOSURES, type OauthToolkit } from "@zs/contracts";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import type { ManagedConnection, PendingManagedConnection } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import type { ReturnNotice } from "@/lib/calendar-sync";
import {
  currentConnections, DisconnectPendingError, isGrantChanged, pendingStorage, ReconnectStartError, reconnectStartNotice, reconnectStore,
  rememberStarted,
} from "@/lib/managed-connections";
import { oauthWords, upper } from "@/lib/oauth-connections";
import { useKeys } from "@/lib/queries";
import { relativeTime } from "@/lib/utils";
import {
  ActionButton, ActionDialog, ConfirmGrantPanel, CONN_STATUS, ConnCard, ConnList, ConnRow, FactList, ReturnBanner, ROW_ACTIONS,
  useArrival, useCloseForNotice, useDisconnectFlow, useIntentMutation, useLeave, useNoticeFocus, Warning, type StatusMeta,
} from "./shared";

const ICONS = { etsy: ShoppingBag, klaviyo: EnvelopeSimple, shippo: Package, faire: Handshake } as const satisfies Record<OauthToolkit, unknown>;
const STATE: Record<ManagedConnection["status"], StatusMeta> = {
  ...CONN_STATUS, disconnected: { label: "Disconnected", tone: "neutral", icon: Clock },
};
type Words = ReturnType<typeof oauthWords>;

/** Owners only: the view renders it once the connections are read. */
export function OauthCard({ toolkit, offered, connections, pending, notice, onNotice, waiting, arrived }: {
  toolkit: OauthToolkit; offered: boolean; connections: readonly ManagedConnection[]; pending: PendingManagedConnection | null;
  notice: ReturnNotice | null; onNotice: (n: ReturnNotice | null) => void; waiting: boolean; arrived: boolean;
}) {
  const words = oauthWords(toolkit);
  const { noticeRef, titleRef, finish, clear } = useNoticeFocus(onNotice);
  useArrival(noticeRef, arrived && notice !== null);
  const items = currentConnections(connections).filter((c) => c.toolkit === toolkit);
  const hasLive = items.some((c) => c.status !== "disconnected");
  const mine = pending?.toolkit === toolkit ? pending : null;
  const canConnect = offered && !hasLive && !mine;
  return (
    <ConnCard prefix={toolkit} testId={`${toolkit}-card`} icon={ICONS[toolkit]} title={words.name} titleRef={titleRef}
      description={words.description}>
      {mine ? <ConfirmAccount key={mine.grantId} toolkit={toolkit} words={words} pending={mine} arrived={arrived} onDone={finish} /> : null}
      {waiting ? (
        <p role="status" className="mb-4 flex items-center gap-2 text-sm text-fg-2" data-testid={`${toolkit}-waiting`}>
          <Clock size={16} aria-hidden className="shrink-0 text-muted" />{words.waiting}
        </p>
      ) : null}
      {notice ? (
        <ReturnBanner notice={notice} noticeRef={noticeRef} titleRef={titleRef} testId={`${toolkit}-return`}
          canManage staffError={words.staffError} onDismiss={clear} />
      ) : null}
      {items.length > 0 ? (
        <ConnList label={`${words.name} connections`} border={canConnect ? "border-y" : "border-t"}>
          {items.map((c) => <AccountRow key={c.id} toolkit={toolkit} words={words} connection={c} offered={offered} cardRef={titleRef} onAction={clear} onNotice={finish} />)}
        </ConnList>
      ) : null}
      {!canConnect ? null : <Connect toolkit={toolkit} words={words} spaced={items.length > 0} onAction={clear} />}
    </ConnCard>
  );
}

function ConfirmAccount({ toolkit, words, pending, arrived, onDone }: {
  toolkit: OauthToolkit; words: Words; pending: PendingManagedConnection; arrived: boolean; onDone: (n: ReturnNotice) => void;
}) {
  const [api, { keys }] = [useApi(), useKeys()];
  const rows: [string, string, string][] = [
    ["Name", pending.accountLabel, `${toolkit}-confirm-label-value`], ["Address", pending.shopDomain, `${toolkit}-confirm-domain`],
    ["Agents can read", upper(words.reads), `${toolkit}-confirm-reads`],
    ["Access tokens", words.tokens(pending.tokensWithAccess), `${toolkit}-confirm-tokens`],
  ];
  return (
    <ConfirmGrantPanel prefix={toolkit} label={`Confirm ${words.name} ${words.account}`} question={`Connect ${pending.accountLabel}?`}
      hint={`Check that this is your ${words.account}. If you did not just connect ${words.name}, choose Cancel.`}
      confirmLabel={`Connect ${words.account}`} pendingKey={keys.managedPending} connectionsKey={keys.managedConnections}
      confirmFn={() => api.confirmManagedConnect(pending.grantId)} cancelFn={() => api.cancelManagedConnect(pending.grantId)}
      cancelNotice={words.cancelNotice} connectedMessage={words.connected}
      errorNotice={words.confirmError} isGrantChanged={isGrantChanged} arrived={arrived} onDone={onDone}>
      <FactList rows={rows} testId={`${toolkit}-confirm-facts`} rowCls="space-y-0.5 sm:contents" dtCls="text-meta"
        ddCls="min-w-0 break-words text-fg-2" className="mt-3 grid gap-x-4 gap-y-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-1" />
      <p className="mt-3 max-w-[68ch] text-sm text-fg-2" data-testid={`${toolkit}-confirm-retention`}>{words.before}</p>
      <div className="mt-2 max-w-[68ch] text-sm text-fg-2" data-testid={`${toolkit}-confirm-disclosure`}>
        <p className="font-semibold">What an agent token with connections access can read</p>
        <p>{READ_SCOPE_DISCLOSURES["connections:read"]}</p>
      </div>
    </ConfirmGrantPanel>
  );
}

function Connect({ toolkit, words, spaced, onAction }: { toolkit: OauthToolkit; words: Words; spaced: boolean; onAction: () => void }) {
  const [api, { leaving, go }] = [useApi(), useLeave()];
  const connect = useMutation({
    mutationFn: () => api.startManagedConnect(toolkit),
    onSuccess: ({ authorizeUrl }) => { rememberStarted(pendingStorage(), toolkit, Date.now()); go(authorizeUrl); },
  });
  const busy = connect.isPending || leaving;
  return (
    <div className={spaced ? "mt-4 space-y-3" : "space-y-3"}>
      <p id={`${toolkit}-before`} className="max-w-[68ch] text-sm text-meta" data-testid={`${toolkit}-before`}>{words.before}</p>
      <ActionButton busy={busy} label={`Connect ${words.name}`} busyLabel={`Opening ${words.name}…`} icon={<Plug aria-hidden />} variant="secondary"
        aria-describedby={`${toolkit}-before`} className="w-full sm:w-auto" data-testid={`${toolkit}-connect`}
        onClick={() => { onAction(); connect.mutate(); }} />
      {connect.isError ? (
        <p role="alert" className="text-sm text-danger" data-testid={`${toolkit}-connect-error`}>{words.connectError(connect.error)}</p>
      ) : null}
    </div>
  );
}

function AccountRow({ toolkit, words, connection: c, offered, cardRef, onAction, onNotice }: {
  toolkit: OauthToolkit; words: Words; connection: ManagedConnection; offered: boolean; onAction: () => void;
  onNotice: (n: ReturnNotice) => void; cardRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [api, { keys }, toast, { leaving, go }] = [useApi(), useKeys(), useToast(), useLeave()];
  const [dialog, setDialog] = useState<"disconnect" | "reconnect" | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const live = c.status === "active" || c.status === "reauthorize";
  const name = c.accountLabel ?? `${words.name} ${words.account}`;
  const { mutation: disconnect, onCloseAutoFocus } = useDisconnectFlow({
    run: (id, opt) => api.disconnectManagedConnection(id, opt), listKey: keys.managedConnections,
    toastText: `Disconnecting ${name}. Agents can no longer read it.`, headingRef, cardRef, onDone: () => setDialog(null),
  });
  const closing = useCloseForNotice(() => setDialog(null), onNotice);
  const reconnect = useIntentMutation<void, { authorizeUrl: string }>({
    keyOf: () => ({ connectionId: c.id }), run: (_i, opt) => reconnectStore(api, c, opt.idempotencyKey),
    invalidate: () => [keys.managedConnections],
    onError: (err) => {
      if (err instanceof ReconnectStartError) closing.closeWith(reconnectStartNotice(err, words.connectError));
      else if (err instanceof DisconnectPendingError) toast(words.connectError(err), "info");
    },
    onSuccess: ({ authorizeUrl }) => { rememberStarted(pendingStorage(), toolkit, Date.now()); setDialog(null); go(authorizeUrl); },
  });
  const canReconnect = c.status === "reauthorize" && offered;
  const actions = live ? (
    <div className={ROW_ACTIONS}>
      {canReconnect ? (
        <Button variant="ink" disabled={leaving} aria-busy={leaving} onClick={() => { reconnect.reset(); setDialog("reconnect"); }}>
          <ArrowsClockwise aria-hidden />Reconnect<span className="sr-only"> {name}</span>
        </Button>
      ) : null}
      <Button variant="danger-outline" onClick={() => { disconnect.reset(); setDialog("disconnect"); }}>
        <Plugs aria-hidden />Disconnect<span className="sr-only"> {name}</span>
      </Button>
    </div>
  ) : null;
  return (
    <ConnRow rowId={`${toolkit}-${c.id}`} testId={`${toolkit}-row`} headingRef={headingRef} name={name}
      status={STATE[c.status]} statusTestId={`${toolkit}-status`} actions={actions}>
      <p className="text-sm break-words text-fg-2">{c.accountDomain}</p>
      {live ? <p className="text-xs text-meta">Checked {relativeTime(c.lastCheckedAt).toLowerCase()}</p> : null}
      {c.status === "reauthorize" ? <Warning testId={`${toolkit}-warning`}>{words.reauthorize(c.reauthorizeReason, offered)}</Warning> : null}
      {c.status === "active" && c.readBlocked ? <Warning testId={`${toolkit}-warning`}>{words.readBlocked}</Warning> : null}
      {c.status === "disconnecting" ? <p className="text-xs text-meta">{words.disconnecting}</p> : null}
      {c.status === "disconnected" && c.revokeFailed ? <Warning testId={`${toolkit}-warning`}>{words.revokeFailed}</Warning> : null}
      <ActionDialog open={live && dialog === "disconnect"} onOpenChange={(o) => setDialog(o ? "disconnect" : null)}
        title={`Disconnect ${words.name}?`} description={`Zero Sum loses access to ${name}.`} bullets={words.disconnect}
        listTestId={`${toolkit}-disconnect-copy`} error={disconnect.isError ? <ErrorNote error={disconnect.error} /> : null}
        busy={disconnect.isPending} onConfirm={() => { onAction(); disconnect.mutate(c.id); }} onCloseAutoFocus={onCloseAutoFocus} />
      <ActionDialog open={canReconnect && dialog === "reconnect"} onOpenChange={(o) => setDialog(o ? "reconnect" : null)}
        title={`Reconnect ${words.name}?`} description={name} listTestId={`${toolkit}-reconnect-copy`} bullets={words.reconnect}
        error={reconnect.isError && !(reconnect.error instanceof ReconnectStartError) ? (
          <p role="alert" className="text-sm text-danger" data-testid={`${toolkit}-reconnect-error`}>{words.connectError(reconnect.error)}</p>
        ) : null}
        cancelLabel="Not now" confirmVariant="ink" confirmLabel="Reconnect" busyLabel="Reconnecting…" confirmIcon={<ArrowsClockwise aria-hidden />}
        busy={reconnect.isPending} onConfirm={() => { onAction(); reconnect.mutate(); }} onCloseAutoFocus={closing.onCloseAutoFocus} />
    </ConnRow>
  );
}
