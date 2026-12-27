import { doneMessage, isApiError, type IntentKeys, createIntentKeys } from "@zs/client";
import { focusManager, QueryClient, QueryClientProvider, useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { CompanionModelStatus, CompanionReportReason, HomeBriefing, OrderRepliesOffer } from "@zs/contracts";
import { randomUUID } from "expo-crypto";
import { useIsFocused } from "expo-router";
import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { API_URL } from "../config";
import { createApi, type OwnerApi, type Paged, type WaitingApproval } from "../lib/api";
import { createCompanion, modelOffer, type Companion } from "../lib/companion";
import { createDesk, type Desk } from "../lib/desk";
import type { Arrival } from "../lib/alerts";
import type { Voice, VoiceState } from "../lib/voice";
import { useToast } from "../ui/toast";
import { alerts, taps } from "./alerts";
import { notice } from "./companion";
import { makeVoice } from "./voice";
import { session } from "./session";

interface App { api: OwnerApi; desk: Desk; companion: Companion; /** Null where the build cannot listen. */ voice: Voice | null; intents: IntentKeys; signOut: () => Promise<void> }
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
    const companion = createCompanion({ api, newId: randomUUID, now: () => Date.now(), onWrote: () => void client.invalidateQueries(), onSpoken: (answer) => void voice?.read(answer.text) });
    const voice = makeVoice((words) => void companion.say(words, client.getQueryData<string>(["zone"]) ?? phoneZone()));
    // A tap on a card while the phone listens or reads is the newer wish, and an answer that is gone is not read on.
    if (voice) companion.subscribe(() => { const { busy, answer } = companion.state(); if (busy) voice.cancel(); else if (!answer) voice.hush(); });
    const desk = createDesk({
      api, newId: randomUUID,
      onDecided: (done, decision) => {
        // Decided for good, also when the list then fails to load again.
        client.setQueryData<InfiniteData<Paged<WaitingApproval>>>(["approvals"], (data) => data && {
          ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((w) => w.approval.id !== done.id) })),
        });
        client.setQueryData<WaitingApproval>(["approval", done.id], (w) => w && { ...w, approval: { ...w.approval, standing: decision === "approve" ? "approved" : "rejected" } });
        companion.acted(done.target.id);
        toast(doneMessage(done, decision));
        // It no longer waits because of this very decision, which the owner just made: nothing to explain.
        const arrival = taps.state();
        if (arrival?.approvalId === done.id) taps.clear(arrival);
      },
      // The action can be of any type, so nothing read before it is trusted after it.
      onSettled: () => void client.invalidateQueries(),
    });
    return { client, app: { api, desk, companion, voice, intents: createIntentKeys(randomUUID), signOut: own.signOut } };
  });
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      focusManager.setFocused(state === "active");
      // "inactive" is a look at the control centre or the phone's own question, not a way out.
      if (state !== "inactive") app.voice?.front(state === "active");
    });
    const reader = AccessibilityInfo.addEventListener("screenReaderChanged", (on) => { if (on) app.voice?.hush(); });
    return () => { sub.remove(); reader.remove(); app.voice?.home(false); client.clear(); };
  }, [client, app]);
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
/** H-10: the next briefing starts where this one was shown. A refusal changes nothing here. */
export function useOpened(briefing: HomeBriefing | undefined, shown: boolean, onOpened?: (asOf: string) => void) {
  const { api } = useApp(), due = briefing?.opened === false ? briefing.asOf : null, tell = useEffectEvent((asOf: string) => onOpened?.(asOf));
  const focused = useIsFocused(), state = useSyncExternalStore(onAppState, () => AppState.currentState), seen = shown && focused && state === "active";
  const told = useRef<string | null>(null); // An answer of the companion keeps its briefing as it came, so it is remembered here.
  useEffect(() => {
    if (due === null || !seen || told.current === due) return;
    told.current = due; // From the start, so a look away and back while it runs sends no second one.
    api.openBriefing(due, { idempotencyKey: randomUUID() }).then(() => tell(due), () => { if (told.current === due) told.current = null; });
  }, [api, due, seen]);
}
/** `shown`: an answer of the companion can take its place, and a briefing that nobody saw stays unopened. */
export function useBriefing(shown: boolean) {
  const { api } = useApp(), { zone, ready } = useZone(), client = useQueryClient();
  const read = useQuery({ queryKey: ["briefing", zone], queryFn: ({ signal }) => api.briefing(zone, { signal }), enabled: ready });
  useOpened(read.data, shown, (asOf) => client.setQueryData<HomeBriefing>(["briefing", zone], (b) => b && b.asOf === asOf ? { ...b, opened: true } : b));
  return read;
}
export function useCompanion() { const { companion } = useApp(); return useSyncExternalStore(companion.subscribe, companion.state); }
const NO_VOICE: VoiceState = { phase: "idle", words: "", notice: null, speaking: false, aloud: false }, noVoice = () => NO_VOICE, never = () => () => {};
export function useVoice() { const { voice } = useApp(); return useSyncExternalStore(voice?.subscribe ?? never, voice?.state ?? noVoice); }
/** Off until the server says that it is on, and for a server that does not know it yet. */
export function useCompanionHere() {
  const { api } = useApp();
  return useQuery({ queryKey: ["companion"], queryFn: ({ signal }) => api.companion({ signal }), staleTime: 60_000 }).data ?? { on: false, model: null };
}
/** CP-16. `offer`: what this member can agree to now. */
export function useCompanionModel() {
  const { model } = useCompanionHere(), owner = useMe().data?.role === "owner";
  return { model, owner, offer: modelOffer(model, owner) };
}
export function useAgreement() {
  const { api } = useApp(), client = useQueryClient();
  return useMutation({
    mutationFn: async (terms: Pick<CompanionModelStatus, "provider" | "wordingVersion"> | null) => {
      // A new key for each tap: both say how it should stand, so twice does no harm, and an old key could repeat an old answer.
      const o = { idempotencyKey: randomUUID() };
      await (terms ? api.agreeCompanion(terms, o) : api.revokeCompanion(o));
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["companion"] }),
  });
}
export function useReport(reportId: string) {
  const { api, intents } = useApp();
  return useMutation({
    mutationFn: async (reason: CompanionReportReason) => {
      const step = { kind: "companion_report", reportId, reason };
      try { await api.reportCompanion({ reportId, reason }, { idempotencyKey: intents.keyFor(step) }); intents.settle(step); } catch (error) { intents.settle(step, error); throw error; }
    },
  });
}
/** `due` once the phone answered that this member has not read the notice here. */
export function useAiNotice() {
  const id = useMe().data?.memberId, client = useQueryClient(), queryKey = ["aiNotice", id];
  const due = useQuery({ queryKey, enabled: id !== undefined, staleTime: Infinity, networkMode: "always", queryFn: () => notice.due(id!) }).data ?? false;
  return { due, read: () => { if (id !== undefined) { client.setQueryData(queryKey, false); void notice.seen(id); } } };
}
/** The approvals that an answer named. Each is read by itself, so its card shows what an approval would do now (OA-9). */
export function useNamedApprovals(ids: readonly string[]) {
  const { api } = useApp();
  return useQueries({ queries: ids.map((id) => ({
    queryKey: ["approval", id], queryFn: ({ signal }: { signal: AbortSignal }) => api.approval(id, { signal }), refetchInterval: 60_000,
  })) });
}
export function useResumeAgents() {
  const { api, intents } = useApp(), client = useQueryClient();
  return useMutation({
    mutationFn: async (revision: number) => {
      const step = { kind: "resume_agents", revision };
      try { await api.resumeAgents(revision, { idempotencyKey: intents.keyFor(step) }); intents.settle(step); } catch (error) { intents.settle(step, error); throw error; }
    },
    onSettled: () => void client.invalidateQueries(), // Not awaited: the companion waits for the resume, not for every screen's reads.
  });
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
  const { api, signOut, voice } = useApp(), client = useQueryClient();
  return async () => {
    voice?.front(false); // Nothing is heard or said for an account that is being left.
    try { await alerts.turnOff(api); await signOut(); } catch (error) { voice?.front(true); void client.invalidateQueries({ queryKey: ["alerts"] }); throw error; }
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
  const { api, companion, intents } = useApp(), client = useQueryClient();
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
    onSettled: (_done, _error, step) => { if (step.kind !== "draft") companion.acted(step.replyId); return client.invalidateQueries(); },
  });
}
/** C-45: an error, also the 404 of an API without order replies and one after an earlier yes, is no offer. */
export function useOrderRepliesOffer(contactId: string): OrderRepliesOffer | null {
  const { api } = useApp();
  const read = useQuery({ queryKey: ["order-replies", contactId], queryFn: ({ signal }) => api.orderRepliesOffer(contactId, { signal }) });
  return read.isSuccess && read.data.offered ? read.data : null;
}
interface OrderStep { contactId: string; orderNumber: string }
export interface OrderAsk extends OrderStep { composition: string }
/** `replaces` makes a new code a new request, also when the answer about the one it replaces was lost. */
export interface CodeAsk extends OrderStep { replaces: string }
export interface CodeCheck extends OrderStep { codeId: string; code: string }
/** One request about an order. Its key outlives the screen, so a retry after a lost answer is still the same request. */
function useOrderStep<A extends OrderStep, R>(kind: string, run: (api: OwnerApi, ask: A, o: { idempotencyKey: string }) => Promise<R>) {
  const { api, intents } = useApp(), client = useQueryClient();
  return useMutation({
    mutationFn: async (ask: A) => {
      const intent = { kind, ...ask };
      try {
        const answer = await run(api, ask, { idempotencyKey: intents.keyFor(intent) });
        intents.settle(intent);
        return answer;
      } catch (error) { intents.settle(intent, error); throw error; }
    },
    onSettled: () => client.invalidateQueries(),
  });
}
export const useOrderQuestion = () => useOrderStep<OrderAsk, { matched: boolean }>("order", (api, { composition: _, ...ask }, o) => api.draftOrderReply(ask, o));
export const useOrderCodeSend = () => useOrderStep<CodeAsk, { codeId: string }>("order-code", (api, { replaces: _, ...ask }, o) => api.sendOrderCode(ask, o));
export const useOrderCodeCheck = () => useOrderStep<CodeCheck, { matched: boolean }>("order-code-check", (api, ask, o) => api.draftOrderReply(ask, o));
export const usePages = <T,>(pages: Paged<T>[] | undefined) => useMemo(() => pages?.flatMap((p) => p.items) ?? [], [pages]);
