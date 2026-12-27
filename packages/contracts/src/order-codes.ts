import { z } from "zod";
import { actionOutSchema, idSchema, instantSchema, obj, targetCmd } from "./primitives.js";
import { orderNumberSchema } from "./shopify.js";

/** Connections C-46: a code goes to the mailbox an order was placed with, for a customer who writes from another one. */
export const ORDER_CODE_SEND_ACTION = "inbox.order-code.send";
export const sendOrderCodeRequestSchema = obj({ contactId: idSchema, orderNumber: orderNumberSchema });
/** IDs of ours only: the action log and the outbox keep neither the number nor an address. */
export const sendOrderCodeCommandSchema = targetCmd("contact", "contactId")(ORDER_CODE_SEND_ACTION, obj({ codeId: idSchema, contactId: idSchema }));
/** The same whether or not there is such an order. */
export const sendOrderCodeOutputSchema = actionOutSchema(obj({ codeId: idSchema, expiresAt: instantSchema }));
export type SendOrderCodeOutput = z.infer<typeof sendOrderCodeOutputSchema>;
