import { ApiError, contactName, createIntentKeys, defaultMessage, errorFromBody, newContactOf, searchTerm } from "@zs/client";
import { listBookingsQuerySchema, listContactsQuerySchema, listDealsQuerySchema, upsertContactRequestSchema, type ContactRecord } from "@zs/contracts";
import { expect, it, vi } from "vitest";
import { createApi } from "../src/lib/api";
import { addCustomer, addedText, mailLink, noCustomer, onePerCustomer, stageOf, wrongField } from "../src/lib/customers";
import type { Fetch } from "../src/lib/request";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, at = "2026-12-27T10:00:00.000Z";
const contact: ContactRecord = {
  id: id(1), tenantId: id(9), displayName: "Mara Ellison", email: "mara@example.com", phone: null,
  consent: { email: null, sms: null }, createdAt: at, updatedAt: at,
};
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, limit: 50, offset: 0, nextOffset: null, nextCursor });
const typed = { displayName: "Mara Ellison", email: "mara@example.com", phone: null };

function phone(answer: (url: URL, init: RequestInit) => unknown) {
  const fetch = vi.fn<Fetch>(async (url, init) => {
    const body = answer(new URL(url), init);
    return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200 });
  });
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  return { fetch, api: api.customers, urls: () => fetch.mock.calls.map(([url]) => new URL(url)) };
}
const query = (url: URL) => Object.fromEntries(url.searchParams);

it("OA-14: every list asks in a form that the server takes", async () => {
  const { api, urls } = phone(() => page([]));
  await api.list("o'hara & co", "next/1", {}); await api.list("", null);
  await api.deals(id(1)); await api.appointments(id(1), Date.parse(at));
  const [search, all, deals, appointments] = urls();
  expect(query(search!)).toEqual({ sort: "name", search: "o'hara & co", limit: "50", cursor: "next/1" });
  expect(listContactsQuerySchema.parse(query(all!))).toMatchObject({ sort: "name", limit: 50 });
  expect(all!.searchParams.has("search")).toBe(false);
  expect(listDealsQuerySchema.parse(query(deals!))).toMatchObject({ contactId: id(1), limit: 20 });
  expect(listBookingsQuerySchema.parse(query(appointments!))).toMatchObject({ contactId: id(1), from: at, status: "confirmed", limit: 20 });
});

it("OA-14: a card says when the server has more than it shows, and a newer server's extra field hides no customer", async () => {
  const { api } = phone((url) => url.pathname.endsWith("/contacts") ? page([{ ...contact, tags: ["vip"] }], "c") : page([], "c"));
  expect((await api.deals(id(1))).more).toBe(true);
  expect(await api.list("", null)).toMatchObject({ items: [contact], nextCursor: "c" });
});

it("OA-14: after a lost answer the same details go again with their key, so a new customer is not called an existing one", async () => {
  const made = new Map<string, boolean>();
  let lose = true;
  const { api, fetch } = phone((_url, init) => {
    const key = new Headers(init.headers).get("Idempotency-Key")!;
    if (!made.has(key)) made.set(key, made.size === 0);
    if (lose) { lose = false; throw new TypeError("Network request failed"); }
    return { actionId: id(20), outboxId: id(21), result: { contact, created: made.get(key) }, replayed: true };
  });
  let n = 0;
  const intents = createIntentKeys(() => id(100 + n++));
  await expect(addCustomer(api, intents, typed)).rejects.toMatchObject({ kind: "network" });
  const added = await addCustomer(api, intents, typed);
  expect(added.created).toBe(true);
  expect(addedText(added)).toBe("Added Mara Ellison.");
  // Answered for good: the same details now are a new wish, and the server finds the record.
  const again = await addCustomer(api, intents, typed);
  expect(addedText(again)).toBe("Mara Ellison is already a customer.");
  expect(upsertContactRequestSchema.parse(JSON.parse(String(fetch.mock.calls[0]![1].body)))).toMatchObject({ mode: "interactive", consent: { email: null, sms: null } });
});

it("OA-14: other details are another save, also while the answer to the first is lost", async () => {
  const keys: string[] = [];
  const { api } = phone((_url, init) => { keys.push(new Headers(init.headers).get("Idempotency-Key")!); throw new TypeError("Network request failed"); });
  let n = 0;
  const intents = createIntentKeys(() => id(100 + n++));
  for (const c of [typed, { ...typed, phone: "+1 (212) 555-0142" }, { ...typed, phone: "+12125550142" }]) await addCustomer(api, intents, c).catch(() => {});
  expect(new Set(keys).size).toBe(2);
  expect(keys[1]).toBe(keys[2]);
});

it("OA-14: an answer about a field stands at that field, and any other is said once", () => {
  const refused = (path: string, message = "Invalid") => errorFromBody(400, { error: { code: "ValidationFailed", message: "Invalid request", details: { issues: [{ path, message }] } } });
  expect(wrongField(refused("phone"))).toBe("phone");
  expect(wrongField(refused("displayName"))).toBe("name");
  const none = refused("", "At least one identity is required");
  expect([wrongField(none), none.message]).toEqual([null, "Add an email or a phone number."]);
  expect(wrongField(new ApiError("network", defaultMessage("network")))).toBeNull();
  expect([noCustomer(new ApiError("not_found", "")), noCustomer(new ApiError("network", ""))]).toEqual([true, false]);
});

it("OA-14: a deal without a stage that the phone knows names none", () => {
  const stage = { id: id(3), name: "Quoted", position: 0, outcome: "open" as const };
  const pipelines = [{ id: id(2), name: "Sales", stages: [stage], archivedStages: [] }];
  expect(stageOf(pipelines, { pipelineId: id(2), stageId: id(3) })).toBe(stage);
  expect(stageOf(pipelines, { pipelineId: id(2), stageId: id(4) })).toBeNull();
  expect(stageOf(undefined, { pipelineId: id(2), stageId: id(3) })).toBeNull();
});

it("OA-14: a retry keeps its key when the email differs only in case, and when the server was too busy to look", async () => {
  const keys: string[] = [];
  const { api } = phone((_url, init) => {
    keys.push(new Headers(init.headers).get("Idempotency-Key")!);
    if (keys.length === 2) return new Response(JSON.stringify({ error: { code: "RateLimited", message: "Too many requests" } }), { status: 429 });
    throw new TypeError("Network request failed");
  });
  let n = 0;
  const intents = createIntentKeys(() => id(100 + n++));
  for (const email of ["Mara@Example.com", "mara@example.com", "mara@example.com"]) await addCustomer(api, intents, { ...typed, email }).catch(() => {});
  expect(new Set(keys).size).toBe(1);
  expect(keys).toHaveLength(3);
});

it("OA-14: a customer who is on two pages shows once, as last read", () => {
  const other = { ...contact, id: id(2) }, named = { ...contact, displayName: "Zoe Ellison" };
  expect(onePerCustomer([contact, other, named])).toEqual([named, other]);
});

it("OA-14: an empty field is no value, a blank name is no name, and a number is searched as it is stored", () => {
  expect(newContactOf({ name: "  ", email: " a@example.com ", phone: "" })).toEqual({ displayName: null, email: "a@example.com", phone: null });
  expect([contactName({ ...contact, displayName: " " }), contactName({ displayName: null, email: null, phone: null })]).toEqual(["mara@example.com", "Unnamed customer"]);
  expect(["+1 (212) 555-0142", " o'hara ", "24-7", "Ann 2125550142"].map(searchTerm)).toEqual(["+12125550142", "o'hara", "24-7", "Ann 2125550142"]);
});

it("OA-14: a mail link keeps the address whole and escapes what could end it early", () => {
  expect(["mara@example.com", "o'hara+a?b&c@example.com", '"a@b"@example.com'].map(mailLink)).toEqual(["mailto:mara@example.com", "mailto:o'hara%2Ba%3Fb%26c@example.com", "mailto:%22a%40b%22@example.com"]);
});
