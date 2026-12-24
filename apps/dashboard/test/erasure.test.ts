// Deletion of a customer and of the business (data-retention.md DR-5, DR-6, DR-9, DR-10, DR-13, DR-14, DR-16, DR-20): client calls, demo, screens.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  businessErasureStateSchema, customerErasureStateSchema, ERASURE_CLOSE_FIRST, erasureRequestSchema, type BusinessErasureState, type ErasureRequest,
} from "@zs/contracts";
import { DELETE_OWNER_ONLY, DeleteView } from "../src/components/account/delete-view";
import { BusinessErasureNotice } from "../src/components/account/erasure-notice";
import { CustomerErasureNotice, DeleteCustomer, deleteCustomerFacts } from "../src/components/customers/delete-customer";
import { DEMO_BUSINESS } from "../src/lib/api/demo/seed";
import { has, lacks, renderClean } from "./dashboard-kit";
import { act, conflict, CONTACT_ID, expectCalls, FB, httpClient, ikey, json, makeDemo, NF, notFound, rej, uid } from "./fixture-kit";
import { failQuery, keys } from "./helpers/render";

let path = "/";
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => path,
}));
const AT = "2026-12-24T15:00:00.000Z", DUE = "2026-12-31T15:00:00.000Z", HOUR = 3_600_000;
const request = (over: Partial<ErasureRequest> = {}): ErasureRequest =>
  ({ id: uid(5), scope: "business", contactId: null, status: "waiting", requestedAt: AT, dueAt: DUE, ...over });
const ofCustomer = request({ scope: "customer", contactId: CONTACT_ID });

describe("the calls (DR-5, DR-13, DR-20)", () => {
  it("asks, reads and takes back, and reads a hub without deletions as null", async () => {
    const state = { request: ofCustomer, upcomingBookings: 2 }, business = { request: request(), closeFirst: ["plan"], stopped: null };
    const { api, calls } = httpClient([json(200, state), json(201, act({ changed: true, request: ofCustomer })), json(200, business),
      json(201, act({ changed: false, request: request() })), json(200, act({ changed: true, request: request({ status: "cancelled" }) })), notFound(), notFound()]);
    expect(await api.getCustomerErasure(CONTACT_ID)).toEqual(state);
    expect(await api.requestCustomerErasure(CONTACT_ID, ikey(1))).toEqual(ofCustomer);
    expect(await api.getBusinessErasure()).toEqual(business);
    expect(await api.requestBusinessErasure("Corner Bakery", ikey(2))).toEqual(request());
    expect((await api.cancelErasure(uid(5), ikey(3))).status).toBe("cancelled");
    expect([await api.getCustomerErasure(CONTACT_ID), await api.getBusinessErasure()]).toEqual([null, null]);
    expectCalls(calls.slice(0, 5), [["GET", `/api/v1/contacts/${CONTACT_ID}/erasure`],
      ["POST", `/api/v1/contacts/${CONTACT_ID}/erasure`, { key: uid(1), body: {} }], ["GET", "/api/v1/erasures/business"],
      ["POST", "/api/v1/erasures/business", { key: uid(2), body: { businessName: "Corner Bakery" } }],
      ["POST", `/api/v1/erasures/${uid(5)}/cancel`, { key: uid(3), body: {} }]]);
  });

  it.each([["name_mismatch", /not the name of this business/], ["close_first", /still open\. Close it first/], ["erasure_closed", /has started or was already taken back/]])(
    "explains %s in plain words", async (reason, copy) => {
      await rej(httpClient([conflict({ reason })]).api.requestBusinessErasure("x", ikey(1)), { kind: "conflict", reason, message: expect.stringMatching(copy) });
    });
});

describe("the demo keeps the rules of the API", () => {
  const START = new Date("2026-10-20T13:00:00.000Z"), at = (ms = 0) => new Date(START.getTime() + ms).toISOString();
  it("one open request per customer, for owners, until its time has come", async () => {
    const demo = makeDemo(START), [contact, other] = (await demo.listContacts()).items, id = contact!.id;
    const read = async () => customerErasureStateSchema.parse(await demo.getCustomerErasure(id));
    expect((await read()).request).toBeNull();
    const asked = erasureRequestSchema.parse(await demo.requestCustomerErasure(id, ikey(1)));
    expect(asked).toMatchObject({ scope: "customer", contactId: id, status: "waiting", requestedAt: at(), dueAt: at(24 * HOUR) });
    expect([await demo.requestCustomerErasure(id, ikey(1)), await demo.requestCustomerErasure(id, ikey(2)), (await read()).request]).toEqual([asked, asked, asked]);
    expect((await demo.getCustomerErasure(other!.id))!.request).toBeNull();
    demo.actAs("staff");
    expect((await read()).request).toEqual(asked);
    await rej(demo.cancelErasure(asked.id, ikey(3)), FB); await rej(demo.requestCustomerErasure(other!.id, ikey(4)), FB);
    demo.actAs("owner");
    expect((await demo.cancelErasure(asked.id, ikey(5))).status).toBe("cancelled");
    expect((await read()).request).toBeNull();
    await rej(demo.cancelErasure(asked.id, ikey(6)), { reason: "erasure_closed" }); await rej(demo.cancelErasure(uid(9), ikey(7)), NF);
    const again = await demo.requestCustomerErasure(id, ikey(8));
    demo.advance(24 * HOUR);
    expect((await read()).request).toEqual({ ...again, status: "erasing" });
    await rej(demo.cancelErasure(again.id, ikey(9)), { reason: "erasure_closed" });
    expect(await demo.getCustomerErasure(uid(9))).toBeNull(); await rej(demo.requestCustomerErasure(uid(9), ikey(10)), NF);
  });

  it("counts the bookings to come, and not the past or cancelled ones", async () => {
    const demo = makeDemo(START), rows = (await demo.listBookings({ status: "all" })).items, counts = { next: 0, over: 0 };
    for (const id of new Set(rows.flatMap((b) => b.customer?.contactId ?? []))) {
      const mine = rows.filter((b) => b.customer?.contactId === id), next = mine.filter((b) => b.status === "confirmed" && Date.parse(b.endsAt) > START.getTime());
      expect((await demo.getCustomerErasure(id))!.upcomingBookings).toBe(next.length);
      counts.next += next.length; counts.over += mine.length - next.length;
    }
    expect([counts.next > 0, counts.over > 0]).toEqual([true, true]);
  });

  it("asks for the name, names what is open, and says that a deletion stopped", async () => {
    const demo = makeDemo(START), read = async () => businessErasureStateSchema.parse(await demo.getBusinessErasure());
    expect(await read()).toEqual({ request: null, closeFirst: [], stopped: null });
    await rej(demo.requestBusinessErasure("Halden", ikey(1)), { reason: "name_mismatch" });
    demo.openElsewhere(["mailbox", "plan"]);
    expect((await read()).closeFirst).toEqual(["plan", "mailbox"]);
    await rej(demo.requestBusinessErasure(DEMO_BUSINESS, ikey(2)), { reason: "close_first", details: { closeFirst: ["plan", "mailbox"] } });
    demo.openElsewhere([]);
    const asked = await demo.requestBusinessErasure(`  ${DEMO_BUSINESS.toUpperCase()} `, ikey(3));
    expect(asked).toMatchObject({ scope: "business", contactId: null, dueAt: at(7 * 24 * HOUR) });
    demo.actAs("staff"); expect(await read()).toEqual({ request: asked, closeFirst: null, stopped: null });
    demo.stopBusinessErasure(["plan"]); expect((await read()).stopped).toBeNull();
    demo.actAs("owner"); expect(await read()).toEqual({ request: null, closeFirst: [], stopped: { at: at(), reasons: ["plan"] } });
    await demo.requestBusinessErasure(DEMO_BUSINESS, ikey(4)); expect((await read()).stopped).toBeNull();
    demo.switchErasures(false); expect(await demo.getBusinessErasure()).toBeNull(); await rej(demo.requestBusinessErasure(DEMO_BUSINESS, ikey(5)), NF);
  });
});

describe("a customer's page (DR-5, DR-9, DR-10)", () => {
  const show = (state: unknown, staff = false) => renderClean(h("div", null, h(CustomerErasureNotice, { contactId: CONTACT_ID, name: "Mira" }),
    h(DeleteCustomer, { contactId: CONTACT_ID, name: "Mira" })), { staff, fill: (c) => c.setQueryData(keys.contactErasure(CONTACT_ID), state) });
  it("offers it to owners only, and shows everybody when it happens", () => {
    has(show({ request: null, upcomingBookings: 0 }), "Delete customer</button>", "24 hours after you confirm");
    for (const html of [show(null), show({ request: null, upcomingBookings: 0 }, true)]) lacks(html, "Delete customer", "deleted");
    const open = show({ request: ofCustomer, upcomingBookings: 0 }), staff = show({ request: ofCustomer, upcomingBookings: 0 }, true);
    has(open, "Mira will be deleted on", "Thu, Dec 31", "Keep customer"); lacks(open, "Delete customer");
    has(staff, "Mira will be deleted on", "Thu, Dec 31"); lacks(staff, "Keep customer");
    const running = show({ request: { ...ofCustomer, status: "erasing" }, upcomingBookings: 0 });
    has(running, "Mira is being deleted now. This cannot be taken back."); lacks(running, "Keep customer");
  });

  it("says on the card what goes, what stays and what is not found", () => {
    expect(deleteCustomerFacts(0).join(" ")).not.toMatch(/upcoming/);
    has(deleteCustomerFacts(1)[1]!, "1 upcoming appointment stays in your calendar", "nobody can tell the customer");
    has(deleteCustomerFacts(3)[1]!, "3 upcoming appointments stay");
    has(deleteCustomerFacts(0).join(" "), "do-not-contact list", "agreed to a text", "the proof stays", "Words about them elsewhere are not found");
  });
});

describe("the account page and the notice (DR-13, DR-14, DR-16)", () => {
  const state = (over: Partial<BusinessErasureState> = {}): BusinessErasureState => ({ request: null, closeFirst: [], stopped: null, ...over });
  const show = (s: BusinessErasureState | null, o: { staff?: boolean; balance?: number } = {}) => renderClean(h(DeleteView), {
    staff: o.staff ?? false, fill: (c) => {
      c.setQueryData(keys.businessErasure, s);
      if (o.balance !== undefined) c.setQueryData(keys.wallet, { currency: "usd", balance: o.balance, reserved: 0, available: o.balance });
    },
  });
  const notice = (s: BusinessErasureState | null, staff = false) =>
    renderClean(h(BusinessErasureNotice), { staff, fill: (c) => c.setQueryData(keys.businessErasure, s) });

  it("offers the export first, says what stays, and asks for the name", () => {
    const html = show(state(), { balance: 4118 });
    has(html, "7 days after you confirm", 'href="/account/export"', "Your wallet holds $41.18. It is lost with the business", "ask support for it first",
      "What goes and what stays", "for 7 years", "for 4 years", "Halden &amp; Rowe Fine Jewelry</strong>", "Type the name to confirm", ">Delete this business</button>");
    expect(html.indexOf("Export your data")).toBeLessThan(html.indexOf("Type the name"));
    has(show(state()), "Money that is left in your wallet is lost"); lacks(show(state(), { balance: 0 }), "wallet holds", "in your wallet");
    lacks(show(state({ request: request() })), "Type the name", "Close these first");
    has(show(null), "Not switched on yet"); lacks(show(null), "Type the name");
    const staff = show(state(), { staff: true }); has(staff, DELETE_OWNER_ONLY); lacks(staff, "Type the name", "what stays");
    has(renderClean(h(DeleteView), { fill: (c) => failQuery(c, keys.businessErasure, new Error("x")) }), "Something went wrong. Try again.");
  });

  it("lists what has to be closed first, each with its screen", () => {
    const html = show(state({ closeFirst: [...ERASURE_CLOSE_FIRST] }));
    has(html, "Close these first", "Your plan renews", 'href="/account/plan"', "Your store is connected", "A Google Calendar is connected",
      'href="/account/connections"', "Contact support to disconnect it"); lacks(html, "Type the name");
    has(show(state({ stopped: { at: DUE, reasons: ["plan", "mailbox"] } })), "The deletion stopped on", "Thu, Dec 31",
      "because this was open: your plan, your outreach mailbox.", "Type the name");
  });

  it("shows every member the date on every page, and owners that it stopped", () => {
    const planned = state({ request: request() });
    has(notice(planned), "will be deleted on", "Thu, Dec 31", "Keep this business");
    const staff = notice({ ...planned, closeFirst: null }, true); has(staff, "will be deleted on"); lacks(staff, "Keep this business");
    has(notice(state({ request: request({ status: "erasing" }) })), "is being deleted now");
    const stopped = state({ stopped: { at: DUE, reasons: ["plan"] } });
    has(notice(stopped), "stopped, and nothing was deleted", 'href="/account/delete"');
    path = "/account/delete"; lacks(notice(stopped), "stopped"); path = "/";
    for (const s of [null, state()]) lacks(notice(s), "delet");
  });
});
