import { doneMessage, isApiError, type IntentKeys, createIntentKeys } from "@zs/client";
import { focusManager, QueryClient, QueryClientProvider, useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import { useIsFocused } from "expo-router";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { AppState } from "react-native";
import { API_URL } from "../config";
import { createApi, type OwnerApi, type Paged, type WaitingApproval } from "../lib/api";
import { createDesk, type Desk } from "../lib/desk";
import type { Arrival } from "../lib/alerts";
import { useToast } from "../ui/toast";
import { alerts, taps } from "./alerts";
import { session } from "./session";

interface App { api: OwnerApi; desk: Desk; intents: IntentKeys; signOut: () => Promise<void> }
const AppContext = createContext<App | null>(null);
export function useApp(): App {
  const app = useContext(AppContext);
  if (!app) throw new Error("Only a signed-in screen has this");
  return app;
}
const FINAL = ["unauthorized", "forbidden", "not_found", "invalid_response"] as const;
const retry = (n: number, error: unknown) => n < 2 && !FINAL.some((kind) => isApiError(error, kind));

/** Everything read for one signed-in person. It lives as long as the signed-in screens do, so sign-out forgets it all (OA-8). */
export function AppProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [{ client, app }] = useState(() => {
    const client = new QueryClient({ defaultOptions: { queries: { retry, staleTime: 0 }, mutations: { retry: false } } });
    const own = session.bound(), api = createApi({ baseUrl: API_URL, fetch: (url, init) => fetch(url, init), session: own });
    const desk = createDesk({
      api, newId: randomUUID,
      onDecided: (done, decision) => {
        // Decided for good, also when the list then fails to load again.
        client.setQueryData<InfiniteData<Paged<WaitingApproval>>>(["approvals"], (data) => data && {
          ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((w) => w.approval.id !== done.id) })),
        });
        toast(doneMessage(done, decision));
        // It no longer waits because of this very decision, which the owner just made: nothing to explain.
        const arrival = taps.state();
        if (arrival?.approvalId === done.id) taps.clear(arrival);
      },
      // The action can be of any type, so nothing read before it is trusted after it.
      onSettled: () => void client.invalidateQueries(),
    });
    return { client, app: { api, desk, intents: createIntentKeys(randomUUID), signOut: own.signOut } };
  });
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => focusManager.setFocused(state === "active"));
    return () => { sub.remove(); client.clear(); };
  }, [client]);
  return <QueryClientProvider client={client}><AppContext value={app}>{children}</AppContext></QueryClientProvider>;
}

export const phoneZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export function useMe() { const { api } = useApp(); return useQuery({ queryKey: ["me"], queryFn: ({ signal }) => api.me({ signal }), staleTime: 60_000 }); }
export function useCan(permission: string) { return useMe().data?.permissions.includes(permission) ?? false; }
/** The business's own zone; the phone's until it is known, or when there is none. `ready` once it will not change. */
export function useZone() {
  const { api } = useApp(), read = useQuery({ queryKey: ["zone"], queryFn: ({ signal }) => api.zone({ signal }), staleTime: Infinity });
  return { zone: read.data ?? phoneZone(), ready: !read.isPending };
}
export function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now()), timer = setInterval(tick, 60_000), sub = AppState.addEventListener("change", (s) => { if (s === "active") tick(); });
    return () => { clearInterval(timer); sub.remove(); };
  }, []);
  return now;
}

const onAppState = (listener: () => void) => { const sub = AppState.addEventListener("change", listener); return () => sub.remove(); };
export function useBriefing() {
  const { api } = useApp(), { zone, ready } = useZone(), client = useQueryClient();
  const read = useQuery({ queryKey: ["briefing", zone], queryFn: ({ signal }) => api.briefing(zone, { signal }), enabled: ready });
  const { data } = read, due = data?.opened === false ? data.asOf : null;
  const focused = useIsFocused(), state = useSyncExternalStore(onAppState, () => AppState.currentState), seen = focused && state === "active";
  // H-10: the next briefing starts where this one was shown. A refusal changes nothing here.
  useEffect(() => {
    if (due === null || !seen) return;
    api.openBriefing(due, { idempotencyKey: randomUUID() }).then(() => {
      client.setQueryData<typeof data>(["briefing", zone], (b) => b && b.asOf === due ? { ...b, opened: true } : b);
    }, () => undefined);
  }, [api, client, due, seen, zone]);
  return read;
}
export function useResults(allowed: boolean) {
  const { api } = useApp(), { zone, ready } = useZone();
  return useQuery({ queryKey: ["results", zone], queryFn: ({ signal }) => api.results(zone, { signal }), enabled: ready && allowed });
}
export function useApprovals() {
  const { api } = useApp();
  return useInfiniteQuery({
    queryKey: ["approvals"], queryFn: ({ pageParam, signal }) => api.approvals(pageParam, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (page) => page.nextCursor, refetchInterval: 60_000,
  });
}
export function useApprovalCount() {
  const { api } = useApp();
  return useQuery({ queryKey: ["approvalCount"], queryFn: ({ signal }) => api.approvalCount({ signal }), refetchInterval: 60_000 }).data ?? 0;
}
export const useArrival = () => useSyncExternalStore(taps.subscribe, taps.state);
/** The approval that a tapped alert named. It may be older than what the list has loaded, or decided by now. */
export function useArrived(arrival: Arrival | null) {
  const { api } = useApp(), id = arrival?.approvalId ?? null;
  return useQuery({ queryKey: ["approval", id], queryFn: ({ signal }) => api.approval(id!, { signal }), enabled: id !== null, refetchInterval: 60_000 });
}
/** Shown to a member who approves, when the server sends alerts to the app; and to anybody on a phone that is signed up, so it can be stopped. */
export function useAlerts() {
  const { api } = useApp(), me = useMe(), can = useCan("approve");
  const read = useQuery({
    queryKey: ["alerts", can], enabled: me.data !== undefined, refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => alerts.here(can ? await api.alerts({ signal }) : null),
  });
  return read.data && (read.data.offered || read.data.state === "other" || read.data.state === "on") ? read.data : null;
}
export function useAlertSwitch() {
  const { api } = useApp(), client = useQueryClient();
  return useMutation({
    networkMode: "always", mutationFn: async (on: boolean) => on ? alerts.turnOn(api) : alerts.turnOff(api),
    onSettled: () => client.invalidateQueries({ queryKey: ["alerts"] }),
  });
}
/** A-21: the phone's row goes first, while the session can still remove it. */
export function useSignOut() {
  const { api, signOut } = useApp(), client = useQueryClient();
  return async () => {
    await alerts.turnOff(api);
    try { await signOut(); } catch (error) { void client.invalidateQueries({ queryKey: ["alerts"] }); throw error; }
  };
}
export function useDesk() { const { desk } = useApp(); return useSyncExternalStore(desk.subscribe, desk.state); }
export function useThreads() {
  const { api } = useApp();
  return useInfiniteQuery({
    queryKey: ["threads"], queryFn: ({ pageParam, signal }) => api.threads(pageParam, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (page) => page.nextCursor, refetchInterval: 60_000,
  });
}
export function useThread(id: string) {
  const { api } = useApp();
  return useQuery({ queryKey: ["thread", id], queryFn: ({ signal }) => api.thread(id, { signal }), refetchInterval: 30_000 });
}

export type ReplyStep =
  | { kind: "draft"; composition: string; contactId: string; subject: string | null; body: string }
  | { kind: "approve"; replyId: string; destination: string } | { kind: "discard"; replyId: string };
/** One key per step until the server has answered for good (OA-9). `composition` keeps a new reply with the same words apart from an
 *  older one whose answer was lost: that key would only give the older draft back, also when it was discarded since. */
export function useReplyStep() {
  const { api, intents } = useApp(), client = useQueryClient();
  return useMutation({
    mutationFn: async (step: ReplyStep) => {
      const o = { idempotencyKey: intents.keyFor(step) };
      try {
        if (step.kind === "draft") await api.draftReply({ contactId: step.contactId, subject: step.subject, body: step.body }, o);
        else if (step.kind === "approve") await api.approveReply(step.replyId, step.destination, o);
        else await api.discardReply(step.replyId, o);
        intents.settle(step);
      } catch (error) { intents.settle(step, error); throw error; }
    },
    onSettled: () => client.invalidateQueries(),
  });
}
export const usePages = <T,>(pages: Paged<T>[] | undefined) => useMemo(() => pages?.flatMap((p) => p.items) ?? [], [pages]);
