"use client";

import { Clock } from "@phosphor-icons/react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { isOauthToolkit } from "@zs/contracts";
import { ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { returnNotice, type ReturnNotice } from "@/lib/calendar-sync";
import {
  forgetPending, MANAGE_MANAGED_CONNECTIONS, PENDING_TIMEOUT_MESSAGE, pendingRemembered, pendingStorage, rememberPending,
  rememberStarted, returnNotice as shopifyReturnNotice, startedToolkit,
} from "@/lib/managed-connections";
import { returnWords, shownToolkits, toolkitName } from "@/lib/oauth-connections";
import { listed } from "@/lib/plural";
import { useKeys, useManagedConnections, useOfferedToolkits, usePendingManagedConnect, useSetup } from "@/lib/queries";
import { orderConnections } from "@/lib/recommended-connections";
import { useCan } from "@/lib/session";
import { isApiError } from "@/lib/api";
import { GoogleCalendarCard } from "./google-calendar-card";
import { OauthCard } from "./oauth-card";
import { ReturnBanner, useArrival } from "./shared";
import { ShopifyCard } from "./shopify-card";
import { useConnectStatus, type ConnectStatusWords } from "./use-connect-status";

const OFFERED = ["google_calendar", "shopify"] as const;
const SHOPIFY_WORDS: ConnectStatusWords = { toolkit: "shopify", timeout: PENDING_TIMEOUT_MESSAGE, notice: shopifyReturnNotice };
const oauthOrNull = (toolkit: string | null) => (toolkit !== null && isOauthToolkit(toolkit) ? toolkit : null);
const wordsFor = (toolkit: string | null): ConnectStatusWords =>
  toolkit === "shopify" ? SHOPIFY_WORDS : returnWords(oauthOrNull(toolkit));

export function ConnectionsView() {
  const [notice, setNotice] = useState<ReturnNotice | null>(null);
  // `at` is null when this tab does not know which service came back; the page then says it, not a card.
  const [managed, setManaged] = useState<{ at: string | null; notice: ReturnNotice } | null>(null);
  // Kept apart from the notice: acting on one card must not change whose answer is awaited.
  const [waiting, setWaiting] = useState<{ on: string | null } | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [arrived, setArrived] = useState(false);
  const canManage = useCan(MANAGE_MANAGED_CONNECTIONS);
  const [offered, connections, pending] = [useOfferedToolkits(canManage), useManagedConnections(canManage), usePendingManagedConnect(canManage)];
  const grant = canManage ? pending.data ?? null : null;
  // An account waiting for a yes is shown even when the list cannot be read: it ends in ten minutes.
  const rows = connections.data ?? (connections.isError && grant ? [] : null);
  const toolkits = canManage && rows ? shownToolkits(connections.data ? offered.data ?? [] : [], rows, grant?.toolkit ?? null) : [];
  useEffect(() => {
    if (pendingRemembered(pendingStorage(), Date.now())) setWaiting({ on: startedToolkit(pendingStorage(), Date.now()) });
  }, []);
  useConnectStatus(waiting !== null && canManage, wordsFor(waiting?.on ?? null), (n) => {
    forgetPending(pendingStorage()); setWaiting(null); setManaged(n && { at: waiting?.on ?? null, notice: n }); setArrived(true);
  });
  const noticeOf = (id: string) => (managed?.at === id ? managed.notice : null);
  const setNoticeOf = useCallback((id: string) => (n: ReturnNotice | null) =>
    setManaged((now) => (n ? { at: id, notice: n } : now?.at === id ? null : now)), []);
  const settledCards = !canManage || ((connections.isSuccess || connections.isError) && !offered.isLoading);
  const onPage = (id: string | null) => id === null || (id !== "shopify" && settledCards && !toolkits.some((t) => t === id));
  const names = listed(["Google Calendar", "Shopify", ...toolkits.filter((t) => offered.data?.includes(t)).map(toolkitName)]);
  const setup = useSetup();
  const settled = !(setup.isPending && setup.fetchStatus === "fetching");
  const template = setup.isError ? undefined : setup.data?.templates.find((t) => t.id === setup.data?.applied?.templateId);
  const { keys } = useKeys();
  const cards: Record<(typeof OFFERED)[number], ReactNode> = {
    google_calendar: <GoogleCalendarCard notice={notice} onNotice={setNotice} />,
    shopify: <ShopifyCard notice={noticeOf("shopify")} onNotice={setNoticeOf("shopify")} waiting={waiting?.on === "shopify"} arrived={arrived} />,
  };
  return (
    <>
      <PageHeader titleRef={titleRef} title="Connections" description={`Accounts this business uses. Connect ${names} here.`} />
      <Suspense fallback={null}>
        <ReturnSync param="calendar"
          invalidate={(out) => [keys.calendarPending, keys.calendarConnections, ...(out === "connected" ? [keys.slotsAll] : [])]}
          onReturn={(out, reason) => { const n = returnNotice(out, reason); if (n || out === "confirm") setNotice(n); }} />
        <ReturnSync param="connection" invalidate={() => [keys.managedPending, keys.managedConnections]}
          onReturn={(out, reason) => {
            const [store, now] = [pendingStorage(), Date.now()], at = startedToolkit(store, now), n = wordsFor(at).notice(out, reason);
            setManaged(n && { at, notice: n });
            if (out !== "pending") forgetPending(store);
            else { if (at) rememberStarted(store, at, now); rememberPending(store, now); }
            setWaiting(out === "pending" ? { on: at } : null); setArrived(out !== "pending");
          }} />
      </Suspense>
      {managed && onPage(managed.at) ? (
        <PageNotice notice={managed.notice} staffError={returnWords(null).staffError} canManage={canManage}
          titleRef={titleRef} onDismiss={() => setManaged(null)} />
      ) : null}
      {waiting && onPage(waiting.on) && canManage ? (
        <p role="status" className="mb-4 flex items-center gap-2 text-sm text-fg-2" data-testid="connection-waiting">
          <Clock size={16} aria-hidden className="shrink-0 text-muted" />{returnWords(oauthOrNull(waiting.on)).waiting}
        </p>
      ) : null}
      {canManage && pending.isError && !isApiError(pending.error, "not_found") ? (
        <div className="mb-4" data-testid="connection-pending-error">
          <ErrorNote error={pending.error} retry={() => void pending.refetch()}
            message="We couldn't check whether an account is waiting for you to confirm." />
        </div>
      ) : null}
      {settled ? orderConnections(OFFERED, template?.recommendedConnections ?? []).map(({ id, recommended }) => (
        <Fragment key={id}>
          {recommended && template ? (
            <p className="mb-2 text-sm font-semibold text-muted" data-testid={`recommended-${id}`}>Recommended for {template.label}</p>
          ) : null}
          {cards[id]}
        </Fragment>
      )) : <LoadingRows rows={2} label="Loading connections" />}
      {settled && rows ? toolkits.map((id) => (
        <OauthCard key={id} toolkit={id} offered={offered.data?.includes(id) ?? false} connections={rows} pending={grant}
          notice={noticeOf(id)} onNotice={setNoticeOf(id)} waiting={waiting?.on === id} arrived={arrived} />
      )) : null}
      {settled && canManage && (connections.isLoading || offered.isLoading) ? <LoadingRows rows={2} label="Loading other services" /> : null}
      {canManage && offered.isError && !isApiError(offered.error, "not_found") ? (
        <ErrorNote error={offered.error} retry={() => void offered.refetch()} message="We couldn't check which other services you can connect." />
      ) : null}
    </>
  );
}

function PageNotice({ notice, staffError, canManage, titleRef, onDismiss }: {
  notice: ReturnNotice; staffError: string; canManage: boolean; titleRef: RefObject<HTMLHeadingElement | null>; onDismiss: () => void;
}) {
  const noticeRef = useRef<HTMLDivElement>(null);
  useArrival(noticeRef, true);
  return (
    <ReturnBanner notice={notice} noticeRef={noticeRef} titleRef={titleRef} testId="connection-return"
      canManage={canManage} staffError={staffError} onDismiss={onDismiss} />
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
