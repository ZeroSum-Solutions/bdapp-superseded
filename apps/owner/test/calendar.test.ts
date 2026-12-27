import { ApiError, createIntentKeys } from "@zs/client";
import { cancelBookingRequestSchema, createBookingRequestSchema, listBookingsQuerySchema, slotsQuerySchema } from "@zs/contracts";
import { expect, it, vi } from "vitest";
import { createApi } from "../src/lib/api";
import { bookedText, bookTime, isDay, weekOf } from "../src/lib/calendar";
import type { Fetch } from "../src/lib/request";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, at = "2026-12-27T10:00:00.000Z";
const office = { id: id(2), timeZone: "America/New_York" }, ask = { resourceId: id(2), startsAt: "2027-01-05T15:00:00.000Z" };
const record = {
  id: id(3), tenantId: id(9), resourceId: id(2), startsAt: ask.startsAt, endsAt: "2027-01-05T15:30:00.000Z", occupiedStartsAt: ask.startsAt, occupiedEndsAt: "2027-01-05T15:30:00.000Z",
  bufferBeforeMinutes: 0, bufferAfterMinutes: 0, status: "confirmed", createdAt: at,
};
const detail = { ...record, source: "owner", intakeItemId: null, customer: { contactId: id(1), name: "Mara Ellison", status: "linked" }, customerRevision: 1 };
const mara = { id: id(1), name: "Mara Ellison" };
const done = (result: unknown) => ({ actionId: id(20), outboxId: id(21), result, replayed: false });
const refuse = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: code } }), { status });
const lose = () => { throw new TypeError("Network request failed"); };

function phone(answer: (path: string, init: RequestInit, url: URL) => unknown) {
  const fetch = vi.fn<Fetch>(async (url, init) => {
    const u = new URL(url), body = answer(`${init.method ?? "GET"} ${u.pathname}`, init, u);
    return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200 });
  });
  let n = 0;
  return { api: createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } }).calendar, intents: createIntentKeys(() => id(100 + n++)),
    calls: () => fetch.mock.calls.map(([url, init]) => ({ url: new URL(url), path: `${init.method ?? "GET"} ${new URL(url).pathname}`, key: new Headers(init.headers).get("Idempotency-Key"), body: init.body ? JSON.parse(String(init.body)) as unknown : null })) };
}
const query = (url: URL) => Object.fromEntries(url.searchParams);

it("OA-15: a day is asked for in the calendar's own zone, also when the clocks change on it", async () => {
  const { api, calls } = phone((path) => path.endsWith("/slots") ? { resourceId: id(2), timeZone: office.timeZone, zone: office.timeZone, slots: [] } : { items: [], limit: 100, offset: 0, nextOffset: null, nextCursor: null });
  await api.booked(office, "2027-03-14"); await api.open(office, "2027-03-14");
  const [booked, open] = calls().map(({ url }) => query(url));
  const day = { from: "2027-03-14T05:00:00.000Z", to: "2027-03-15T04:00:00.000Z", resourceId: id(2) };
  expect(listBookingsQuerySchema.parse(booked)).toMatchObject({ ...day, limit: 100 });
  expect(slotsQuerySchema.parse(open)).toMatchObject({ ...day, zone: office.timeZone });
});
it("OA-15: a day with more than one page says so, and a newer server's extra field hides nothing", async () => {
  const { api } = phone(() => ({ items: [{ ...record, source: "owner", intakeItemId: null, customer: null, room: "2" }], limit: 100, offset: 0, nextOffset: 100, nextCursor: "c" }));
  expect(await api.booked(office, "2027-01-05")).toMatchObject({ more: true, items: [{ id: id(3), customer: null }] });
});
it("OA-15: the time is booked first, then the customer is linked, and both are said", async () => {
  const { api, intents, calls } = phone((path) => path.endsWith("/link") ? done({ bookingId: id(3), customer: detail.customer, revision: 1 }) : done(record));
  const booked = await bookTime(api, intents, ask, mara);
  expect(bookedText(booked, office.timeZone)).toBe("Booked Tue, Jan 5 at 10:00 AM for Mara Ellison.");
  const [create, link] = calls();
  expect(createBookingRequestSchema.parse(create!.body)).toEqual(ask);
  expect(link).toMatchObject({ path: `POST /v1/booking/bookings/${id(3)}/contact/link`, body: { contactId: id(1), expectedRevision: 0 } });
});
it("OA-15: after a lost answer the same time goes again with its key, whoever the customer is now", async () => {
  let first = true;
  const { api, intents, calls } = phone((path) => { if (path.endsWith("/link")) return done({ bookingId: id(3), customer: detail.customer, revision: 1 }); if (first) { first = false; return lose(); } return done(record); });
  await expect(bookTime(api, intents, ask, null)).rejects.toMatchObject({ kind: "network" });
  expect((await bookTime(api, intents, ask, mara)).added).toBe("yes");
  expect(calls()[1]!.key).toBe(calls()[0]!.key);
  await bookTime(api, intents, ask, null);
  expect(calls().at(-1)!.key).not.toBe(calls()[0]!.key);
});
it("OA-15: a time that was taken is a failure and links nobody", async () => {
  const { api, intents, calls } = phone(() => refuse(409, "Conflict"));
  await expect(bookTime(api, intents, ask, mara)).rejects.toBeInstanceOf(ApiError);
  expect(calls()).toHaveLength(1);
});
it.each([
  ["refused", () => refuse(403, "TenantDenied"), () => lose(), "no", ", but Mara Ellison was not added to it."],
  ["lost, but it had arrived", lose, () => detail, "yes", " for Mara Ellison."],
  ["lost, and nobody is on it yet", lose, () => ({ ...detail, customer: null }), "unsure", ". We could not check that Mara Ellison was added to it."],
  ["lost, and so is the check", lose, lose, "unsure", ". We could not check that Mara Ellison was added to it."],
] as const)("OA-15: when the customer step is %s, the booking still stands and is not sent again", async (_name, link, read, added, said) => {
  const { api, intents, calls } = phone((path) => path.endsWith("/link") ? link() : path.startsWith("GET") ? read() : done(record));
  const booked = await bookTime(api, intents, ask, mara);
  expect(booked.added).toBe(added);
  expect(bookedText(booked, office.timeZone)).toBe(`Booked Tue, Jan 5 at 10:00 AM${said}`);
  expect(calls().filter((c) => c.path === "POST /v1/booking/bookings")).toHaveLength(1);
});
it("OA-15: a cancellation sends the reason and the email choice in the server's form", async () => {
  const { api, calls } = phone(() => done({ booking: { ...record, status: "cancelled" }, cancelledAt: at, reason: null, customerNotice: "off" }));
  expect((await api.cancel(id(3), { reason: null, notifyCustomer: false }, { idempotencyKey: id(50) })).customerNotice).toBe("off");
  expect(cancelBookingRequestSchema.parse(calls()[0]!.body)).toEqual({ reason: null, notifyCustomer: false });
});
it("OA-15: weeks run Monday to Sunday over a year's end, and a link's odd date is not a day", () => {
  expect(weekOf("2027-01-03")).toEqual(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"]);
  expect(weekOf("2026-12-28")[0]).toBe("2026-12-28");
  expect(["2027-02-28", "2027-02-30", "2027-13-01", "soon", undefined].map(isDay)).toEqual([true, false, false, false, false]);
});
