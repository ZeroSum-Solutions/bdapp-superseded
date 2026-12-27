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

it("C-45: asks whether an order can be answered, and sends the number with the key it was given", async () => {
  const id = "00000000-0000-4000-8000-000000000001", answers = [
    new Response(JSON.stringify({ offered: true }), { status: 200 }),
    new Response(JSON.stringify({ actionId: id, result: { replyId: id, approvalId: id, matched: false, connectionId: null, orderId: null } }), { status: 201 }),
    new Response(JSON.stringify({ error: { code: "NotFound", message: "Not found", details: {} } }), { status: 404 }),
  ];
  const fetch = vi.fn<Fetch>(async () => answers.shift()!);
  const api = createApi({ baseUrl: "https://api.test", fetch, session: { accessToken: async () => "token" } });
  expect(await api.orderRepliesOffered(id)).toBe(true);
  expect(fetch.mock.calls[0]![0]).toBe(`https://api.test/v1/inbox/order-replies?contactId=${id}`);
  expect(await api.draftOrderReply({ contactId: id, orderNumber: "1042" }, { idempotencyKey: "k1" })).toEqual({ matched: false });
  expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "POST", headers: { "Idempotency-Key": "k1" }, body: JSON.stringify({ contactId: id, orderNumber: "1042" }) });
  await expect(api.orderRepliesOffered(id)).rejects.toMatchObject({ kind: "not_found" });
});
