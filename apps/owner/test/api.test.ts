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
