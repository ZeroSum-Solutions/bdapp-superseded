// Order replies and the Faire link, as the dashboard asks for them (connections.md C-33, C-44, C-45).
import { ORDER_CODE, ORDER_QUESTION, orderOutcome, readOrderCode, readOrderNumber } from "@zs/client";
import { expect, it } from "vitest";
import { DEMO_CODE, DEMO_FAIRE_ORDER, DEMO_ORDER, DEMO_OTHER_ORDER } from "../src/lib/api/demo/order-replies";
import { ACTION_ID, act, CONTACT_ID, expectCall, expectFail, httpClient, ikey, json, makeDemo, RESOURCE_ID } from "./fixture-kit";

const EMAIL = "ada@example.com";

it("C-45: reads a number as the API does and never says why one did not match", () => {
  expect(readOrderNumber("  #1042 ")).toBe("1042");
  for (const bad of ["", "   ", "my order", "10/42"]) expect(readOrderNumber(bad), bad).toBeNull();
  expect(orderOutcome("1042", true)).toMatchObject({ tone: "info", message: expect.stringContaining("matches this customer") });
  const no = orderOutcome("1042", false);
  expect(no).toMatchObject({ tone: "warn", message: expect.stringContaining("check the number") });
  expect(no.message).not.toMatch(/exist|someone|other customer|wrong/i);
  expect(ORDER_QUESTION.help).toContain("until it is approved");
});

it("C-45: calls the six routes with the exact bodies that were shown", async () => {
  const at = "2026-12-27T00:00:00.000Z", buyer = { id: "r_1", name: "Juniper Lane Gifts" };
  const link = { id: RESOURCE_ID, toolkit: "faire", buyer, email: EMAIL, linkedAt: at, expiresAt: "2027-12-27T00:00:00.000Z", status: "active" };
  const draft = { replyId: RESOURCE_ID, approvalId: ACTION_ID, matched: false, connectionId: null, orderId: null };
  const { api, calls } = httpClient([
    json(200, { offered: true }), json(201, act(draft)), json(200, { link }), json(200, { buyer, email: EMAIL }),
    json(201, act({ linkId: RESOURCE_ID, contactId: CONTACT_ID, connectionId: ACTION_ID })), json(200, act({ contactId: CONTACT_ID, linkId: RESOURCE_ID })),
  ]);
  expect(await api.getOrderRepliesOffer(CONTACT_ID)).toEqual({ offered: true });
  expectCall(calls[0], "GET", `/api/v1/inbox/order-replies?contactId=${CONTACT_ID}&include=codes`);
  expect(await api.draftOrderReply({ contactId: CONTACT_ID, orderNumber: "1042" }, ikey(1))).toEqual(draft);
  expectCall(calls[1], "POST", "/api/v1/inbox/order-replies", { body: { contactId: CONTACT_ID, orderNumber: "1042" }, key: ikey(1).idempotencyKey });
  expect((await api.getBuyerLink(CONTACT_ID)).link).toEqual(link);
  expectCall(calls[2], "GET", `/api/v1/contacts/${CONTACT_ID}/buyer-link`);
  expect(await api.previewBuyerLink(CONTACT_ID, "FR1")).toEqual({ buyer, email: EMAIL });
  expectCall(calls[3], "POST", `/api/v1/contacts/${CONTACT_ID}/buyer-link/preview`, { body: { orderNumber: "FR1" }, noKey: true });
  const yes = { orderNumber: "FR1", buyerId: buyer.id, email: EMAIL };
  await api.createBuyerLink(CONTACT_ID, yes, ikey(2));
  expectCall(calls[4], "POST", `/api/v1/contacts/${CONTACT_ID}/buyer-link`, { body: yes, key: ikey(2).idempotencyKey });
  await api.endBuyerLink(CONTACT_ID, RESOURCE_ID, ikey(3));
  expectCall(calls[5], "POST", `/api/v1/contacts/${CONTACT_ID}/buyer-link/end`, { body: { linkId: RESOURCE_ID }, key: ikey(3).idempotencyKey });
});

it("C-45: the demo offers nothing without a store, then drafts and says only matched or not", async () => {
  const api = makeDemo();
  expect(await api.getOrderRepliesOffer(CONTACT_ID)).toEqual({ offered: false });
  await expectFail(api.draftOrderReply({ contactId: CONTACT_ID, orderNumber: DEMO_ORDER }, ikey(1)), { kind: "conflict", reason: "store_not_connected" });
  api.connectManagedNow("etsy");
  expect(await api.getOrderRepliesOffer(CONTACT_ID)).toEqual({ offered: true, codes: { open: null } });
  expect(await api.draftOrderReply({ contactId: CONTACT_ID, orderNumber: DEMO_ORDER }, ikey(2))).toMatchObject({ matched: true });
  expect(await api.draftOrderReply({ contactId: CONTACT_ID, orderNumber: "9999" }, ikey(3)))
    .toMatchObject({ matched: false, connectionId: null, orderId: null });
});

it("C-44: a Faire shop answers only through a live link that the owner confirmed as shown", async () => {
  const api = makeDemo();
  api.connectManagedNow("faire");
  expect(await api.getOrderRepliesOffer(CONTACT_ID)).toEqual({ offered: false });
  await expectFail(api.previewBuyerLink(CONTACT_ID, "FR0"), { reason: "order_not_found" });
  const shown = await api.previewBuyerLink(CONTACT_ID, DEMO_FAIRE_ORDER);
  const yes = { orderNumber: DEMO_FAIRE_ORDER, buyerId: shown.buyer.id, email: shown.email };
  await expectFail(api.createBuyerLink(CONTACT_ID, { ...yes, email: "other@example.com" }, ikey(1)), { reason: "concurrent_update" });
  await api.createBuyerLink(CONTACT_ID, yes, ikey(2));
  expect((await api.getBuyerLink(CONTACT_ID)).link).toMatchObject({ status: "active", buyer: shown.buyer, email: shown.email });
  expect(await api.draftOrderReply({ contactId: CONTACT_ID, orderNumber: DEMO_FAIRE_ORDER }, ikey(3))).toMatchObject({ matched: true });
  api.expireBuyerLink(CONTACT_ID);
  expect((await api.getBuyerLink(CONTACT_ID)).link).toMatchObject({ status: "expired" });
  expect(await api.getOrderRepliesOffer(CONTACT_ID)).toEqual({ offered: false });
  const { id } = (await api.getBuyerLink(CONTACT_ID)).link!;
  await expectFail(api.endBuyerLink(CONTACT_ID, RESOURCE_ID, ikey(4)), { kind: "not_found" });
  await api.endBuyerLink(CONTACT_ID, id, ikey(5));
  expect(await api.getBuyerLink(CONTACT_ID)).toEqual({ link: null });
  api.actAs("staff");
  await expectFail(api.getBuyerLink(CONTACT_ID), { kind: "forbidden" });
});

it("C-46: reads a code as people write it, and no wording tells whether the order exists or where the code went", () => {
  expect(readOrderCode(" 4821 3906 ")).toBe("48213906");
  expect(readOrderCode("4821-3906")).toBe("48213906");
  for (const bad of ["", "4821390", "482139061", "4821390a"]) expect(readOrderCode(bad), bad).toBeNull();
  expect(ORDER_CODE.sent("1043")).toBe("If order 1043 exists, a code is on its way to the email on it.");
  for (const words of [ORDER_CODE.offer, ORDER_CODE.sent("1043"), ORDER_CODE.help("Dec 28, 3:00 PM")]) expect(words).not.toContain("@");
});

it("C-46: asks for a code and gives it back on the two routes", async () => {
  const sent = { codeId: RESOURCE_ID, expiresAt: "2026-12-28T10:00:00.000Z" };
  const draft = { replyId: RESOURCE_ID, approvalId: ACTION_ID, matched: true, connectionId: ACTION_ID, orderId: "5501043" };
  const { api, calls } = httpClient([json(201, act(sent)), json(201, act(draft))]), asked = { contactId: CONTACT_ID, orderNumber: "1043" };
  expect(await api.sendOrderCode(asked, ikey(1))).toEqual(sent);
  expectCall(calls[0], "POST", "/api/v1/inbox/order-codes", { body: asked, key: ikey(1).idempotencyKey });
  const given = { ...asked, codeId: RESOURCE_ID, code: "48213906" };
  expect(await api.draftOrderReply(given, ikey(2))).toEqual(draft);
  expectCall(calls[1], "POST", "/api/v1/inbox/order-replies", { body: given, key: ikey(2).idempotencyKey });
});

it("C-46: the demo's code opens an order placed with another address, once, and only an owner sends one", async () => {
  const api = makeDemo(), asked = { contactId: CONTACT_ID, orderNumber: DEMO_OTHER_ORDER };
  api.connectManagedNow("etsy");
  expect(await api.draftOrderReply(asked, ikey(1))).toMatchObject({ matched: false });
  const { codeId } = await api.sendOrderCode(asked, ikey(2));
  expect((await api.getOrderRepliesOffer(CONTACT_ID)).codes?.open).toMatchObject({ codeId, orderNumber: DEMO_OTHER_ORDER });
  await expectFail(api.draftOrderReply({ ...asked, codeId, code: "00000000" }, ikey(3)), { reason: "code_not_confirmed" });
  await expectFail(api.draftOrderReply({ ...asked, orderNumber: DEMO_ORDER, codeId, code: DEMO_CODE }, ikey(4)), { reason: "code_not_confirmed" });
  expect(await api.draftOrderReply({ ...asked, codeId, code: DEMO_CODE }, ikey(5))).toMatchObject({ matched: true });
  await expectFail(api.draftOrderReply({ ...asked, codeId, code: DEMO_CODE }, ikey(6)), { reason: "code_not_confirmed" });
  expect((await api.getOrderRepliesOffer(CONTACT_ID)).codes).toEqual({ open: null });
  await api.sendOrderCode(asked, ikey(7)); await api.sendOrderCode(asked, ikey(8));
  await expectFail(api.sendOrderCode(asked, ikey(9)), { reason: "too_many_codes" });
  api.actAs("staff");
  await expectFail(api.sendOrderCode(asked, ikey(10)), { kind: "forbidden" });
});
