/** Order replies and the Faire link behind them, in the same words on the web and in the app (connections.md C-45). */
import { orderNumberSchema } from "@zs/contracts";

export const ORDER_QUESTION = {
  title: "Answer an order question",
  help: "We look the order up in your store and write a draft reply. Nothing is sent until it is approved.",
  label: "Order number", missing: "Enter an order number: letters, digits and hyphens only.",
  submit: "Look up order", busy: "Looking up…",
} as const;
/** The number as the store knows it, or null for text that no store uses as one. */
export function readOrderNumber(text: string): string | null {
  const read = orderNumberSchema.safeParse(text);
  return read.success ? read.data : null;
}
/** Says whether it matched, and never why it did not: the hub cannot tell a wrong number from someone else's order (C-31). */
export const orderOutcome = (orderNumber: string, matched: boolean) => matched
  ? { tone: "info", message: `Order ${orderNumber} is this customer's. The draft with its details waits for approval in the conversation.` } as const
  : { tone: "warn", message: `We could not match order ${orderNumber} to this customer. The draft gives no order details and asks them to check the number.` } as const;
