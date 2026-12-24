// data-retention.md DR-5, DR-6, DR-13: member edge of deletion requests. Mounted by the HTTP API only; no MCP tool or automation reaches it.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { qFirst } from "../common.js";
import { mustFind, parseId, parseInput, parsePrincipal, writeWith } from "../edge/dispatch-util.js";
import { memberDispatch, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember, type MemberAccess } from "../members/access.js";
import { closeFirst, openErasure, stoppedErasure, upcomingBookings } from "./requests.js";

export function createErasureSession(deps: EdgeDependencies, principal: Principal) {
  const { tenantId, actorId } = parsePrincipal(principal), write = writeWith(memberDispatch(deps, principal), tenantId);
  const read = <T>(permission: C.Permission | null, work: (tx: Transaction, access: MemberAccess) => Promise<T>) =>
    deps.db.tenant(tenantId, async (tx) => work(tx, await requireMember(tx, tenantId, actorId, permission)));
  return {
    requestCustomer: async (rawId: unknown, key: unknown) =>
      write(key, C.CUSTOMER_ERASURE_REQUEST_ACTION, "contact", parseId(rawId, "contact ID"), {}, C.erasureOutputSchema),
    requestBusiness: async (body: unknown, key: unknown) =>
      write(key, C.BUSINESS_ERASURE_REQUEST_ACTION, "tenant", tenantId, parseInput(C.businessErasureInputSchema, body), C.erasureOutputSchema),
    cancel: async (rawId: unknown, key: unknown) =>
      write(key, C.ERASURE_CANCEL_ACTION, C.ERASURE_TARGET, parseId(rawId, "request ID"), {}, C.erasureOutputSchema),
    async customerState(rawId: unknown): Promise<C.CustomerErasureState> {
      const id = parseId(rawId, "contact ID");
      return read("customers", async (tx) => {
        mustFind(await qFirst(tx, "SELECT 1 AS found FROM crm_contacts WHERE tenant_id=$1 AND id=$2 AND erased_at IS NULL", [tenantId, id]));
        return {
          request: await openErasure(tx, tenantId, id),
          upcomingBookings: await upcomingBookings(tx, tenantId, id, new Date(readClock(deps.clock))),
        };
      });
    },
    businessState: (): Promise<C.BusinessErasureState> => read(null, async (tx, { role }) => {
      const request = await openErasure(tx, tenantId, null);
      return C.roleCan(role, "erase") ? { request, closeFirst: await closeFirst(tx, tenantId), stopped: await stoppedErasure(tx, tenantId, new Date(readClock(deps.clock))) }
        : { request, closeFirst: null, stopped: null };
    }),
  };
}
export type ErasureSession = ReturnType<typeof createErasureSession>;
