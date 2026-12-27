import { expect, it, vi } from "vitest";
import { createApi } from "../src/lib/api";
import type { Fetch } from "../src/lib/request";

it("OA-11: asks for the profile, or the account screen has no name or email to show", async () => {
  const me = {
    userId: "00000000-0000-4000-8000-000000000001", memberId: "00000000-0000-4000-8000-000000000002", tenantId: "00000000-0000-4000-8000-000000000003",
    role: "owner", permissions: ["approve", "something.new"], email: "owner@example.com", businessName: "Halden & Rowe",
  };
  const fetch = vi.fn<Fetch>(async () => new Response(JSON.stringify(me), { status: 200 }));
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  expect(await api.me()).toMatchObject({ email: "owner@example.com", businessName: "Halden & Rowe", permissions: ["approve", "something.new"] });
  expect(fetch.mock.calls[0]![0]).toBe("https://api.test/v1/me?include=profile");
});

it("C-46: asks for a code with only the customer and the number, and gives one back with the code it was typed for", async () => {
  const id = "00000000-0000-4000-8000-000000000001", answers = [
    { actionId: id, result: { codeId: id, expiresAt: "2026-12-28T10:00:00.000Z" } },
    { actionId: id, result: { replyId: id, approvalId: id, matched: true, connectionId: id, orderId: "5501043" } },
  ];
  const fetch = vi.fn<Fetch>(async () => new Response(JSON.stringify(answers.shift()), { status: 201 }));
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  const asked = { contactId: id, orderNumber: "1043" }, given = { ...asked, codeId: id, code: "48213906" };
  expect(await api.sendOrderCode(asked, { idempotencyKey: "k1" })).toEqual({ codeId: id });
  expect(fetch.mock.calls[0]![0]).toBe("https://api.test/v1/inbox/order-codes");
  expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", headers: { "Idempotency-Key": "k1" }, body: JSON.stringify(asked) });
  expect(await api.draftOrderReply(given, { idempotencyKey: "k2" })).toEqual({ matched: true });
  expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { "Idempotency-Key": "k2" }, body: JSON.stringify(given) });
});

it("C-46: an answer that does not name the code is not a code that was sent", async () => {
  const id = "00000000-0000-4000-8000-000000000001", fetch = vi.fn<Fetch>(async () => new Response("{}", { status: 201 }));
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  await expect(api.sendOrderCode({ contactId: id, orderNumber: "1043" }, { idempotencyKey: "k1" })).rejects.toMatchObject({ kind: "invalid_response" });
});

it("C-45: asks whether an order can be answered, and sends the number with the key it was given", async () => {
  const id = "00000000-0000-4000-8000-000000000001", answers = [
    new Response(JSON.stringify({ offered: true, codes: { open: null } }), { status: 200 }),
    new Response(JSON.stringify({ actionId: id, result: { replyId: id, approvalId: id, matched: false, connectionId: null, orderId: null } }), { status: 201 }),
    new Response(JSON.stringify({ error: { code: "NotFound", message: "Not found", details: {} } }), { status: 404 }),
  ];
  const fetch = vi.fn<Fetch>(async () => answers.shift()!);
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  expect(await api.orderRepliesOffer(id)).toEqual({ offered: true, codes: { open: null } });
  expect(fetch.mock.calls[0]![0]).toBe(`https://api.test/v1/inbox/order-replies?contactId=${id}&include=codes`);
  expect(await api.draftOrderReply({ contactId: id, orderNumber: "1042" }, { idempotencyKey: "k1" })).toEqual({ matched: false });
  expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "POST", headers: { "Idempotency-Key": "k1" }, body: JSON.stringify({ contactId: id, orderNumber: "1042" }) });
  await expect(api.orderRepliesOffer(id)).rejects.toMatchObject({ kind: "not_found" });
});
