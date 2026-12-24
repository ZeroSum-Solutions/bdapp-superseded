import { z } from "zod";
import { actionOutSchema, cmdSchema, cpText, emptyObjectSchema, idSchema, instantSchema, nonnegInt, obj, tenantCmdSchema } from "./primitives.js";

/** Deletion of one customer or of the whole business (data-retention.md DR-5, DR-6, DR-12 to DR-14). */
export const CUSTOMER_ERASURE_REQUEST_ACTION = "customer.erasure.request";
export const BUSINESS_ERASURE_REQUEST_ACTION = "business.erasure.request";
export const ERASURE_CANCEL_ACTION = "erasure.cancel";
export const ERASURE_TARGET = "erasure_request";
/** DR-12: the worker's own receipt, on the same contact. No member, token or approval can run it. */
export const CUSTOMER_ERASURE_FINISH_ACTION = "customer.erasure.finish";
/** DR-15: the same, on the business. */
export const BUSINESS_ERASURE_FINISH_ACTION = "business.erasure.finish";
/** DR-5, DR-13: how long an owner can take it back. */
export const CUSTOMER_ERASURE_WAIT_HOURS = 24;
export const BUSINESS_ERASURE_WAIT_HOURS = 7 * 24;

export const ERASURE_STATUSES = ["waiting", "erasing", "finished", "cancelled", "stopped"] as const;
/** DR-14: what an owner ends first, each on its own screen. */
export const ERASURE_CLOSE_FIRST = ["plan", "connection", "calendar", "mailbox"] as const;
export const erasureCloseFirstSchema = z.enum(ERASURE_CLOSE_FIRST);
export type ErasureCloseFirst = z.infer<typeof erasureCloseFirstSchema>;

export const erasureRequestSchema = obj({
  id: idSchema, scope: z.enum(["customer", "business"]), contactId: idSchema.nullable(), status: z.enum(ERASURE_STATUSES),
  requestedAt: instantSchema, dueAt: instantSchema,
});
export type ErasureRequest = z.infer<typeof erasureRequestSchema>;

export const requestCustomerErasureCommandSchema = cmdSchema(CUSTOMER_ERASURE_REQUEST_ACTION, "contact", emptyObjectSchema);
/** DR-13: the owner types the name to be sure. It is the business's own, so it may stay in the action. */
export const businessErasureInputSchema = obj({ businessName: cpText(200) });
export const requestBusinessErasureCommandSchema = tenantCmdSchema(BUSINESS_ERASURE_REQUEST_ACTION, "tenant", businessErasureInputSchema);
export const cancelErasureCommandSchema = cmdSchema(ERASURE_CANCEL_ACTION, ERASURE_TARGET, emptyObjectSchema);
export const finishCustomerErasureCommandSchema = cmdSchema(CUSTOMER_ERASURE_FINISH_ACTION, "contact", obj({ requestId: idSchema }));
export const finishBusinessErasureCommandSchema = tenantCmdSchema(BUSINESS_ERASURE_FINISH_ACTION, "tenant", obj({ requestId: idSchema }));
/** How many of each kind of record, and nothing else. */
export const erasureFinishedSchema = actionOutSchema(obj({ outcome: z.literal("completed"), counts: z.record(z.string(), nonnegInt) }));
/** `changed` is false when an open request was already there. */
export const erasureOutputSchema = actionOutSchema(obj({ changed: z.boolean(), request: erasureRequestSchema }));
export type ErasureOutput = z.infer<typeof erasureOutputSchema>;

/** The open request, if there is one, and what the confirm card has to say (DR-9). */
export const customerErasureStateSchema = obj({ request: erasureRequestSchema.nullable(), upcomingBookings: nonnegInt });
export type CustomerErasureState = z.infer<typeof customerErasureStateSchema>;
/** DR-14: how long owners are told that a deletion stopped. A new request ends it too. */
export const ERASURE_STOPPED_DAYS = 30;
/** For a member who cannot ask for the deletion, `closeFirst` and `stopped` are null. */
export const businessErasureStateSchema = obj({
  request: erasureRequestSchema.nullable(), closeFirst: z.array(erasureCloseFirstSchema).nullable(),
  stopped: obj({ at: instantSchema, reasons: z.array(erasureCloseFirstSchema) }).nullable(),
});
export type BusinessErasureState = z.infer<typeof businessErasureStateSchema>;
