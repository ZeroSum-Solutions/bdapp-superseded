import * as C from "@zs/contracts";
import { errorFromBody, isApiError } from "@zs/client";
import { z } from "zod";
import { readKnown, request, type Fetch } from "./request";
import type { Session } from "./session";

export interface Read { signal?: AbortSignal | undefined }
export interface Write { idempotencyKey: string }
/** `whole`: this version of the app knows every field that the server sent for it (OA-9). */
export interface WaitingApproval { approval: C.ApprovalView; whole: boolean }
export interface OpenThread { thread: C.ThreadDetail; whole: boolean }
export interface Paged<T> { items: T[]; nextCursor: string | null }
export type Me = z.output<typeof C.meReadSchema>;
export type TurnRequest = C.CompanionTurnRequest;
/** `intent` is text, because an installed app outlives the server's list of them. */
export interface Answer { intent: string | null; text: string; cards: C.CompanionCard[]; reportId?: string }
/** `model` is null while no model can be asked, and for a status that this app cannot read. */
export interface CompanionHere { on: boolean; model: C.CompanionModelStatus | null }
export interface OwnerApi {
  me(o?: Read): Promise<Me>;
  zone(o?: Read): Promise<string | null>;
  briefing(zone: string, o?: Read): Promise<C.HomeBriefing>;
  openBriefing(asOf: string, o: Write): Promise<void>;
  results(zone: string, o?: Read): Promise<C.HomeResults>;
  approvals(cursor: string | null, o?: Read): Promise<Paged<WaitingApproval>>;
  approvalCount(o?: Read): Promise<number>;
  approval(id: string, o?: Read): Promise<WaitingApproval>;
  approve(id: string, o: Write): Promise<void>;
  reject(id: string, o: Write): Promise<void>;
  threads(cursor: string | null, o?: Read): Promise<Paged<C.ThreadSummary>>;
  thread(id: string, o?: Read): Promise<OpenThread>;
  draftReply(reply: { contactId: string; subject: string | null; body: string }, o: Write): Promise<void>;
  approveReply(id: string, destination: string, o: Write): Promise<void>;
  discardReply(id: string, o: Write): Promise<void>;
  /** C-45. An API without order replies answers 404. */
  orderRepliesOffer(contactId: string, o?: Read): Promise<C.OrderRepliesOffer>;
  draftOrderReply(question: { contactId: string; orderNumber: string; codeId?: string; code?: string }, o: Write): Promise<{ matched: boolean }>;
  /** C-46: the same answer whether or not there is such an order. */
  sendOrderCode(question: { contactId: string; orderNumber: string }, o: Write): Promise<{ codeId: string }>;
  alerts(o?: Read): Promise<C.AppAlertStatus>;
  addAlertDevice(token: string, o: Write): Promise<C.AlertDevice>;
  removeAlertDevice(id: string, o: Write): Promise<void>;
  companion(o?: Read): Promise<CompanionHere>;
  companionTurn(turn: TurnRequest, o: Write): Promise<Answer>;
  agreeCompanion(terms: C.AgreeCompanionRequest, o: Write): Promise<void>;
  revokeCompanion(o: Write): Promise<void>;
  reportCompanion(report: C.ReportCompanionRequest, o: Write): Promise<void>;
  resumeAgents(expectedRevision: number, o: Write): Promise<void>;
}
const APPROVAL_PAGE = 20, THREAD_PAGE = 30;
const rawPage = z.object({ items: z.array(z.unknown()), nextCursor: z.string().nullable() });
const rawAnswer = z.object({ intent: z.string().nullable(), text: z.string().min(1), cards: z.array(z.unknown()), reportId: z.string().optional().catch(undefined) });
const rawCompanion = z.object({ on: z.boolean(), model: z.unknown().optional() });
const enc = encodeURIComponent;

/** CP-9: each card alone. One that this app does not know is left out, and so is a button whose intent it would send only in part. */
function readCard(card: unknown): C.CompanionCard[] {
  try {
    const { data, unknown } = readKnown(C.companionCardSchema, card);
    return data.kind === "choice" && unknown.length > 0 ? [] : [data];
  } catch { return []; }
}

export function createApi({ baseUrl, fetch, session }: { baseUrl: string; fetch: Fetch; session: Pick<Session, "accessToken"> }): OwnerApi {
  async function call(method: "GET" | "POST" | "DELETE", path: string, o: { body?: unknown; key?: string; signal?: AbortSignal | undefined } = {}): Promise<unknown> {
    const send = async (token: string) => {
      const answer = await request(fetch, `${baseUrl}${path}`, {
        method, headers: {
          Accept: "application/json", Authorization: `Bearer ${token}`,
          ...(o.body === undefined ? {} : { "Content-Type": "application/json" }), ...(o.key ? { "Idempotency-Key": o.key } : {}),
        },
        ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }), ...(o.signal ? { signal: o.signal } : {}),
      });
      if (answer.status < 200 || answer.status >= 300) throw errorFromBody(answer.status, answer.body);
      return answer.body;
    };
    const token = await session.accessToken();
    try { return await send(token); } catch (error) {
      // The API refused before it did anything, so the same request may go again with a new token, once.
      if (!isApiError(error, "unauthorized")) throw error;
      return await send(await session.accessToken(token));
    }
  }
  const get = async <S extends z.ZodType>(path: string, schema: S, o?: Read) => readKnown(schema, await call("GET", path, { signal: o?.signal })).data;
  const act = async (path: string, body: unknown, { idempotencyKey }: Write) => void await call("POST", path, { body, key: idempotencyKey });
  const page = (path: string, limit: number, cursor: string | null) => `${path}${path.includes("?") ? "&" : "?"}limit=${limit}${cursor ? `&cursor=${enc(cursor)}` : ""}`;
  const waiting = (item: unknown): WaitingApproval => {
    const read = readKnown(C.approvalViewSchema, item);
    return { approval: read.data, whole: read.unknown.length === 0 };
  };
  return {
    me: (o) => get("/v1/me?include=profile", C.meReadSchema, o),
    zone: async (o) => (await get("/v1/booking/resources", z.object({ items: z.array(C.resourceSummarySchema) }), o)).items[0]?.timeZone ?? null,
    briefing: (zone, o) => get(`/v1/home/briefing?zone=${enc(zone)}`, C.homeBriefingSchema, o),
    openBriefing: (asOf, o) => act("/v1/home/briefing/open", { asOf }, o),
    results: (zone, o) => get(`/v1/home/results?zone=${enc(zone)}&weekStart=monday`, C.homeResultsSchema, o),
    async approvals(cursor, o) {
      const { data } = readKnown(rawPage, await call("GET", page("/v1/approvals?status=pending", APPROVAL_PAGE, cursor), { signal: o?.signal }));
      return { nextCursor: data.nextCursor, items: data.items.map(waiting) };
    },
    approvalCount: async (o) => (await get("/v1/approvals/summary", C.approvalSummarySchema, o)).pending,
    approval: async (id, o) => waiting(await call("GET", `/v1/approvals/${enc(id)}`, { signal: o?.signal })),
    approve: (id, o) => act(`/v1/approvals/${enc(id)}/approve`, {}, o),
    reject: (id, o) => act(`/v1/approvals/${enc(id)}/reject`, {}, o),
    threads: (cursor, o) => get(page("/v1/inbox/threads", THREAD_PAGE, cursor), C.threadPageSchema, o),
    async thread(id, o) {
      const read = readKnown(C.threadDetailSchema, await call("GET", `/v1/inbox/threads/${enc(id)}`, { signal: o?.signal }));
      return { thread: read.data, whole: read.unknown.length === 0 };
    },
    draftReply: (reply, o) => act("/v1/inbox/replies", reply, o),
    approveReply: (id, destination, o) => act(`/v1/inbox/replies/${enc(id)}/approve`, { destination }, o),
    discardReply: (id, o) => act(`/v1/inbox/replies/${enc(id)}/discard`, {}, o),
    orderRepliesOffer: (contactId, o) => get(`/v1/inbox/order-replies?contactId=${enc(contactId)}&include=codes`, C.orderRepliesOfferSchema, o),
    sendOrderCode: async (question, { idempotencyKey }) => {
      const { codeId } = readKnown(C.sendOrderCodeOutputSchema, await call("POST", "/v1/inbox/order-codes", { body: question, key: idempotencyKey })).data.result;
      return { codeId };
    },
    draftOrderReply: async (question, { idempotencyKey }) => {
      const { matched } = readKnown(C.draftOrderReplyOutputSchema, await call("POST", "/v1/inbox/order-replies", { body: question, key: idempotencyKey })).data.result;
      return { matched };
    },
    alerts: (o) => get("/v1/alerts/app", C.appAlertStatusSchema, o),
    addAlertDevice: async (token, { idempotencyKey }) =>
      readKnown(C.alertDeviceOutputSchema, await call("POST", "/v1/alerts/devices", { body: { token }, key: idempotencyKey })).data.result,
    removeAlertDevice: async (id, { idempotencyKey }) => void await call("DELETE", `/v1/alerts/devices/${enc(id)}`, { key: idempotencyKey }),
    async companion(o) {
      const { on, model } = await get("/v1/companion", rawCompanion, o), known = C.companionModelStatusSchema.safeParse(model);
      return { on, model: known.success ? known.data : null };
    },
    async companionTurn(turn, { idempotencyKey }) {
      const { data } = readKnown(rawAnswer, await call("POST", "/v1/companion/turns", { body: turn, key: idempotencyKey }));
      const { reportId, ...answer } = data;
      return { ...answer, cards: data.cards.flatMap(readCard), ...(reportId ? { reportId } : {}) };
    },
    agreeCompanion: (terms, o) => act("/v1/companion/agreement", terms, o),
    revokeCompanion: async ({ idempotencyKey }) => void await call("DELETE", "/v1/companion/agreement", { key: idempotencyKey }),
    reportCompanion: (report, o) => act("/v1/companion/reports", report, o),
    resumeAgents: (expectedRevision, o) => act("/v1/agents/stop/resume", { expectedRevision }, o),
  };
}
