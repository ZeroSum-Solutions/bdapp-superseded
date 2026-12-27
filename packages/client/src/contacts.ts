/** Adding a customer, and naming one. The server matches records (crm.md C-5 to C-7); a client only writes the request. */
import type { ContactRecord, UpsertContactRequest } from "@zs/contracts";
import { formatPhone } from "./people.js";

export interface NewContact { displayName: string | null; email: string | null; phone: string | null }
/** People write a number with spaces, dots, dashes and brackets. The server takes E.164 only (C-3), and nothing else is guessed. */
export const normalizePhone = (phone: string): string => phone.replace(/[\s().-]/g, "");
export const toUpsertContactRequest = (input: NewContact): UpsertContactRequest => ({
  displayName: input.displayName, email: input.email,
  phone: input.phone === null ? null : normalizePhone(input.phone),
  mode: "interactive", consent: { email: null, sms: null },
});
/** What a member typed. An empty field is no value, not an empty one. */
export const newContactOf = (form: { name: string; email: string; phone: string }): NewContact => ({
  displayName: form.name.trim() || null, email: form.email.trim() || null, phone: form.phone.trim() || null,
});
export const contactName = (c: Pick<ContactRecord, "displayName" | "email" | "phone">) => c.displayName ?? c.email ?? formatPhone(c.phone) ?? "Unnamed customer";
