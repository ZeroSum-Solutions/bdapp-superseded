"use client";

import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { isOauthToolkit } from "@zs/contracts";
import { ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { returnNotice, type ReturnNotice } from "@/lib/calendar-sync";
import {
  forgetPending, MANAGE_MANAGED_CONNECTIONS, PENDING_TIMEOUT_MESSAGE, pendingRemembered, pendingStorage, rememberPending,
  returnNotice as shopifyReturnNotice, startedToolkit,
} from "@/lib/managed-connections";
import { returnWords, shownToolkits, toolkitName } from "@/lib/oauth-connections";
import { listed } from "@/lib/plural";
import { useKeys, useManagedConnections, useOfferedToolkits, usePendingManagedConnect, useSetup } from "@/lib/queries";
import { orderConnections } from "@/lib/recommended-connections";
import { useCan } from "@/lib/session";
import { isApiError } from "@/lib/api";
import { GoogleCalendarCard } from "./google-calendar-card";
import { OauthCard } from "./oauth-card";
import { ReturnBanner, useNoticeFocus } from "./shared";
import { ShopifyCard } from "./shopify-card";
import { useConnectStatus, type ConnectStatusWords } from "./use-connect-status";

const OFFERED = ["google_calendar", "shopify"] as const;
const SHOPIFY_WORDS: ConnectStatusWords = { timeout: PENDING_TIMEOUT_MESSAGE, notice: shopifyReturnNotice };
const wordsFor = (toolkit: string | null): ConnectStatusWords =>
  toolkit === "shopify" ? SHOPIFY_WORDS : returnWords(toolkit !== null && isOauthToolkit(toolkit) ? toolkit : null);

export function ConnectionsView() {
  const [notice, setNotice] = useState<ReturnNotice | null>(null);
  // `toolkit` is null when this tab does not know which service came back; the page then says it, not a card.
  const [managed, setManaged] = useState<{ toolkit: string | null; notice: ReturnNotice | null }>({ toolkit: null, notice: null });
  const [waiting, setWaiting] = useState(false);
  const [arrived, setArrived] = useState(false);
  const canManage = useCan(MANAGE_MANAGED_CONNECTIONS);
  const [offered, connections, pending] = [useOfferedToolkits(canManage), useManagedConnections(canManage), usePendingManagedConnect(canManage)];
  const grant = canManage ? pending.data ?? null : null;
  const toolkits = canManage && connections.data ? shownToolkits(offered.data ?? [], connections.data, grant?.toolkit ?? null) : [];
  const back = managed.toolkit;
  useEffect(() => {
    if (!pendingRemembered(pendingStorage(), Date.now())) return;
    setManaged({ toolkit: startedToolkit(pendingStorage()), notice: null }); setWaiting(true);
  }, []);
  useConnectStatus(waiting && canManage, wordsFor(back), (n) => {
    forgetPending(pendingStorage()); setWaiting(false); setManaged({ toolkit: back, notice: n }); setArrived(true);
  });
  const noticeOf = (id: string) => (back === id ? managed.notice : null);
  const setNoticeOf = useCallback((id: string) => (n: ReturnNotice | null) => setManaged({ toolkit: id, notice: n }), []);
  const settledCards = !canManage || ((connections.isSuccess || connections.isError) && !offered.isLoading);
  const onPage = back === null || (back !== "shopify" && settledCards && !toolkits.some((t) => t === back));
  const names = toolkits.length > 0 ? listed(["Google Calendar", "Shopify", ...toolkits.map(toolkitName)]) : "Google Calendar and Shopify";
  const setup = useSetup();
  const settled = !(setup.isPending && setup.fetchStatus === "fetching");
  const template = setup.isError ? undefined : setup.data?.templates.find((t) => t.id === setup.data?.applied?.templateId);
  const { keys } = useKeys();
  const cards: Record<(typeof OFFERED)[number], ReactNode> = {
    google_calendar: <GoogleCalendarCard notice={notice} onNotice={setNotice} />,
    shopify: <ShopifyCard notice={noticeOf("shopify")} onNotice={setNoticeOf("shopify")} waiting={waiting && back === "shopify"} arrived={arrived} />,
  };
  return (
    <>
      <PageHeader title="Connections" description={`Accounts this business uses. Connect ${names} here.`} />
      <Suspense fallback={null}>
        <ReturnSync param="calendar"
          invalidate={(out) => [keys.calendarPending, keys.calendarConnections, ...(out === "connected" ? [keys.slotsAll] : [])]}
          onReturn={(out, reason) => { const n = returnNotice(out, reason); if (n || out === "confirm") setNotice(n); }} />
        <ReturnSync param="connection" invalidate={() => [keys.managedPending, keys.managedConnections]}
          onReturn={(out, reason) => {
            const toolkit = startedToolkit(pendingStorage());
            setManaged({ toolkit, notice: wordsFor(toolkit).notice(out, reason) });
            if (out === "pending") rememberPending(pendingStorage(), Date.now()); else forgetPending(pendingStorage());
            setWaiting(out === "pending"); setArrived(out !== "pending");
          }} />
      </Suspense>
      {onPage && managed.notice ? (
        <PageNotice notice={managed.notice} staffError={returnWords(null).staffError} canManage={canManage}
          onNotice={(n) => setManaged({ toolkit: null, notice: n })} />
      ) : null}
      {onPage && waiting && canManage ? (
        <p role="status" className="mb-4 text-sm text-fg-2" data-testid="connection-waiting">{returnWords(null).waiting}</p>
      ) : null}
      {settled ? orderConnections(OFFERED, template?.recommendedConnections ?? []).map(({ id, recommended }) => (
        <Fragment key={id}>
          {recommended && template ? (
            <p className="mb-2 text-sm font-semibold text-muted" data-testid={`recommended-${id}`}>Recommended for {template.label}</p>
          ) : null}
          {cards[id]}
        </Fragment>
      )) : <LoadingRows rows={2} label="Loading connections" />}
      {settled && connections.data ? toolkits.map((id) => (
        <OauthCard key={id} toolkit={id} offered={offered.data?.includes(id) ?? false} connections={connections.data} pending={grant}
          notice={noticeOf(id)} onNotice={setNoticeOf(id)} waiting={waiting && back === id} arrived={arrived} />
      )) : null}
      {settled && canManage && (connections.isLoading || offered.isLoading) ? <LoadingRows rows={2} label="Loading other services" /> : null}
      {canManage && offered.isError && !isApiError(offered.error, "not_found") ? (
        <ErrorNote error={offered.error} retry={() => void offered.refetch()} message="We couldn't check which other services you can connect." />
      ) : null}
    </>
  );
}

function PageNotice({ notice, staffError, canManage, onNotice }: {
  notice: ReturnNotice; staffError: string; canManage: boolean; onNotice: (n: ReturnNotice | null) => void;
}) {
  const { noticeRef, titleRef, clear } = useNoticeFocus(onNotice);
  return (
    <ReturnBanner notice={notice} noticeRef={noticeRef} titleRef={titleRef} testId="connection-return"
      canManage={canManage} staffError={staffError} onDismiss={clear} />
  );
}

/** Handles OAuth callback query params once, refreshes queries, and strips the query from the URL. */
function ReturnSync({ param, invalidate, onReturn }: {
  param: "calendar" | "connection"; invalidate: (outcome: string) => QueryKey[];
  onReturn: (outcome: string, reason: string | null) => void;
}) {
  const [params, router, pathname, qc] = [useSearchParams(), useRouter(), usePathname(), useQueryClient()];
  const [outcome, reason, handled] = [params.get(param), params.get("reason"), useRef<string | null>(null)];
  useEffect(() => {
    if (outcome === null) { handled.current = null; return; }
    const search = params.toString();
    if (handled.current === search) return;
    handled.current = search;
    onReturn(outcome, reason);
    for (const queryKey of invalidate(outcome)) void qc.invalidateQueries({ queryKey });
    router.replace(pathname, { scroll: false });
  }, [params, outcome, reason, onReturn, invalidate, qc, router, pathname]);
  return null;
}
