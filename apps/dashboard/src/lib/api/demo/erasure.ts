/** Demo deletion requests (data-retention.md DR-5, DR-6, DR-13, DR-14). They wait and can be taken back; nothing is erased in the demo. */
import * as C from "@zs/contracts";
import type { ZsApi } from "../types";
import * as S from "./shared";

export interface DemoErasureControls {
  /** As with `ERASURES` off: the server knows none of the routes. */
  switchErasures(on: boolean): void;
  /** What is still open at another company, besides the calendars and stores of the demo itself. */
  openElsewhere(kinds: C.ErasureCloseFirst[]): void;
  /** Its week is over and something was open again. */
  stopBusinessErasure(reasons: C.ErasureCloseFirst[]): void;
}
export interface DemoErasureSource {
  hasContact(id: string): boolean; upcomingBookings(contactId: string): number; businessName(): string;
  connected(): Promise<C.ErasureCloseFirst[]>;
}
const typed = (name: string) =>
  name.normalize("NFC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, "\"").replace(/\s+/g, " ").trim().toLowerCase();

export function createDemoErasure(ctx: S.DemoCtx, source: DemoErasureSource): Pick<ZsApi,
  "getCustomerErasure" | "requestCustomerErasure" | "getBusinessErasure" | "requestBusinessErasure" | "cancelErasure"> & DemoErasureControls {
  const requests: C.ErasureRequest[] = [];
  let on = true, elsewhere: C.ErasureCloseFirst[] = [], stopped: C.BusinessErasureState["stopped"] = null;
  /** The worker of the live hub claims a request once it is due. */
  const now = (r: C.ErasureRequest): C.ErasureRequest =>
    (r.status === "waiting" && ctx.now().getTime() >= Date.parse(r.dueAt) ? { ...r, status: "erasing" } : r);
  const open = (contactId: string | null) =>
    requests.map(now).find((r) => r.contactId === contactId && (r.status === "waiting" || r.status === "erasing")) ?? null;
  const add = (contactId: string | null, hours: number) => {
    const at = ctx.now().getTime(), found = open(contactId);
    if (found) return found;
    const request: C.ErasureRequest = {
      id: ctx.newId(), scope: contactId === null ? "business" : "customer", contactId, status: "waiting",
      requestedAt: S.isoAt(at), dueAt: S.isoAt(at, hours * S.HOUR_MS),
    };
    requests.unshift(request); return request;
  };
  const guard = () => { if (!on) throw S.notFound(); S.requireOwner(ctx.actor); };
  const closeFirst = async () => {
    const live = new Set([...elsewhere, ...await source.connected()]);
    return C.ERASURE_CLOSE_FIRST.filter((kind) => live.has(kind));
  };
  return {
    switchErasures(v) { on = v; }, openElsewhere(kinds) { elsewhere = kinds; },
    stopBusinessErasure(reasons) {
      const at = requests.findIndex((r) => r.scope === "business" && r.status === "waiting");
      if (at >= 0) requests[at] = { ...requests[at]!, status: "stopped" };
      stopped = { at: ctx.now().toISOString(), reasons };
    },
    async getCustomerErasure(contactId) {
      await ctx.wait();
      return on && source.hasContact(contactId) ? { request: open(contactId), upcomingBookings: source.upcomingBookings(contactId) } : null;
    },
    requestCustomerErasure: (contactId, options) => ctx.idempotent(C.CUSTOMER_ERASURE_REQUEST_ACTION, { contactId }, options, () => {
      guard();
      if (!source.hasContact(contactId)) throw S.notFound();
      return add(contactId, C.CUSTOMER_ERASURE_WAIT_HOURS);
    }),
    async getBusinessErasure() {
      await ctx.wait();
      if (!on) return null;
      const owner = ctx.actor().role === "owner", request = open(null);
      return { request, closeFirst: owner ? await closeFirst() : null, stopped: owner && !request ? stopped : null };
    },
    async requestBusinessErasure(businessName, options) {
      const live = await closeFirst();
      return ctx.idempotent(C.BUSINESS_ERASURE_REQUEST_ACTION, { businessName }, options, () => {
        guard();
        const name = ctx.parse(C.businessErasureInputSchema, { businessName }).businessName;
        if (typed(name) !== typed(source.businessName())) throw S.conflict("name_mismatch");
        if (live.length > 0) throw S.conflict("close_first", { closeFirst: live });
        stopped = null;
        return add(null, C.BUSINESS_ERASURE_WAIT_HOURS);
      });
    },
    cancelErasure: (id, options) => ctx.idempotent(C.ERASURE_CANCEL_ACTION, { id }, options, () => {
      guard();
      const at = requests.findIndex((r) => r.id === id);
      if (at < 0) throw S.notFound();
      if (now(requests[at]!).status !== "waiting") throw S.conflict("erasure_closed");
      return requests[at] = { ...requests[at]!, status: "cancelled" };
    }),
  };
}
