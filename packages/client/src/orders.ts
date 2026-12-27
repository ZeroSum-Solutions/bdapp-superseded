/** Order replies and the Faire link behind them, in the same words on the web and in the app (connections.md C-45, C-46). */
import { orderCodeSchema, orderNumberSchema } from "@zs/contracts";

export const ORDER_QUESTION = {
  title: "Answer an order question",
  help: "We look the order up in your store and write a draft reply. Nothing is sent until it is approved.",
  label: "Order number", missing: "Enter an order number: up to 40 letters, digits and hyphens.",
  submit: "Look up order", busy: "Looking up…",
} as const;
/** The number as the store knows it, or null for text that no store uses as one. */
export function readOrderNumber(text: string): string | null {
  const read = orderNumberSchema.safeParse(text);
  return read.success ? read.data : null;
}
/** Says whether it matched, and never why it did not: the hub cannot tell a wrong number from someone else's order (C-31). */
export const orderOutcome = (orderNumber: string, matched: boolean) => matched
  ? { tone: "info", message: `Order ${orderNumber} matches this customer. The draft with its details is in the conversation.` } as const
  : { tone: "warn", message: `We could not match order ${orderNumber} to this customer. The draft gives no order details and asks them to check the number.` } as const;

/** The one-time code (C-46). None of these words may say whether there is such an order, or where a code went. */
export const ORDER_CODE = {
  offer: "Did they order with another email address? Email a one-time code to the address on the order. When they write it back here, enter it to get the draft with the details.",
  send: "Email a code", sending: "Sending…", again: "Send a new code",
  label: (orderNumber: string) => `Code for order ${orderNumber}`,
  sent: (orderNumber: string) => `If order ${orderNumber} exists, a code is on its way to the email on it.`,
  help: (until: string) => `The customer finds the 8 digits in the mailbox they ordered with and writes them back here. Enter the newest code they got. It works once, until ${until}.`,
  missing: "Enter the 8 digits of the code.", submit: "Check code", busy: "Checking…",
  confirmed: (orderNumber: string) => `The code is right. The draft with the details of order ${orderNumber} is in the conversation.`,
} as const;
/** The digits, without the spaces and hyphens that people put in, or null when they are not a whole code. */
export function readOrderCode(text: string): string | null {
  const read = orderCodeSchema.safeParse(text);
  return read.success ? read.data : null;
}
export interface CodeRequest { orderNumber: string; attempt: string }
/** One press is one request. Only a send that just failed goes again as it was, so the shop is asked for the same code; any other is new,
 *  also after a lost answer, or the server would repeat an old answer and no email would go. */
export const codeRequest = (last: { isError: boolean; variables: CodeRequest | undefined }, orderNumber: string, newId: () => string): CodeRequest =>
  last.isError && last.variables?.orderNumber === orderNumber ? last.variables : { orderNumber, attempt: newId() };
