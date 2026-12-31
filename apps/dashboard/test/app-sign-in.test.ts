import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appSessionSchema } from "@zs/contracts";
import { appRefresh, appSignIn, appSignOut, appVerify } from "../src/lib/server/app-sign-in";
import { createLiveHarness, ORIGIN, type LiveHarness } from "./helpers/live";
import { sharedLimiterStore } from "./helpers/shared-limiter";
import { chunkedBody, chunks } from "./helpers/streams";

const OWNER = "owner@example.com";
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`${ORIGIN}/api/app/${path}`, {
  method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
});
const answer = async (res: Response) => [res.status, ((await res.json()) as { error?: string }).error];
const wrong = (code: string) => (code === "000000" ? "000001" : "000000");
async function signedIn(h: LiveHarness) {
  const limiter = sharedLimiterStore().limiter();
  const asked = await appSignIn(post("sign-in", { email: OWNER }), h.setup, limiter);
  expect([asked.status, asked.headers.getSetCookie()]).toEqual([204, []]);
  const res = await appVerify(post("verify", { email: OWNER, code: h.gotrue.lastCode(OWNER)! }), h.setup, limiter);
  expect(res.status).toBe(200);
  return { res, session: appSessionSchema.parse(await res.json()) };
}
/** Supabase answers every call with this instead. `null`: it does not answer. */
const supabaseAnswers = (h: LiveHarness, status: number | null, at = "/auth/v1/"): void => {
  const real = h.config.fetch!;
  h.config.fetch = async (input, init) => {
    if (!new URL(String(input)).pathname.startsWith(at)) return real(input, init);
    if (status === null) throw new TypeError("fetch failed");
    return Response.json({ error_code: "x" }, { status });
  };
};

describe("owner app sign-in (owner-app.md)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("OA-1: a code from the email gives a session once, with no cookie", async () => {
    const h = createLiveHarness({ ttlSeconds: 900 });
    const { res, session } = await signedIn(h);
    expect([session.expiresInSeconds, res.headers.get("cache-control"), res.headers.getSetCookie()]).toEqual([900, "no-store", []]);
    expect(h.store.sessions.size).toBe(1);
    const again = await appVerify(post("verify", { email: OWNER, code: h.gotrue.lastCode(OWNER)! }), h.setup, sharedLimiterStore().limiter());
    expect(await answer(again)).toEqual([401, "code"]);
  });

  it("OA-2: refuses a browser on every route before it counts or reads anything", async () => {
    const h = createLiveHarness(), store = sharedLimiterStore(), lim = store.limiter();
    for (const headers of [{ Origin: ORIGIN }, { Origin: "null" }, { "Sec-Fetch-Site": "same-origin" }] as Record<string, string>[]) {
      for (const run of [
        () => appSignIn(post("sign-in", { email: OWNER }, headers), h.setup, lim), () => appVerify(post("verify", {}, headers), h.setup, lim),
        () => appRefresh(post("refresh", {}, headers), h.setup), () => appSignOut(post("sign-out", {}, headers), h.setup),
      ]) expect((await run()).status).toBe(403);
    }
    expect([store.calls.length, h.gotrue.calls.length]).toEqual([0, 0]);
  });

  it("OA-3: codes and requests share one limit, bad bodies count, and a limiter that is down closes both", async () => {
    const h = createLiveHarness(), store = sharedLimiterStore(), lim = store.limiter({ perAddress: 3 });
    await appSignIn(post("sign-in", { email: OWNER }), h.setup, lim);
    const code = h.gotrue.lastCode(OWNER)!;
    expect(await answer(await appVerify(post("verify", { email: OWNER, code: wrong(code) }), h.setup, lim))).toEqual([401, "code"]);
    expect(await answer(await appVerify(post("verify", { nonsense: 1 }), h.setup, lim))).toEqual([401, "code"]);
    const blocked = await appVerify(post("verify", { email: OWNER, code }), h.setup, lim);
    expect([Number(blocked.headers.get("retry-after")) > 0, ...(await answer(blocked))]).toEqual([true, 429, "rate_limited"]);
    expect((await appSignIn(post("sign-in", { email: OWNER }), h.setup, lim)).status).toBe(429);
    store.outage = "down";
    expect((await appVerify(post("verify", { email: OWNER, code }), h.setup, lim)).status).toBe(502);
    expect((await appSignIn(post("sign-in", { email: OWNER }), h.setup, lim)).status).toBe(502);
    expect(h.store.sessions.size).toBe(0);
  });

  it("OA-4: an unknown address reads like a known one", async () => {
    const h = createLiveHarness(), lim = sharedLimiterStore().limiter();
    const ask = await appSignIn(post("sign-in", { email: "nobody@example.com" }), h.setup, lim);
    expect([ask.status, await ask.text()]).toEqual([204, ""]);
    expect(await answer(await appVerify(post("verify", { email: "nobody@example.com", code: "123456" }), h.setup, lim))).toEqual([401, "code"]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    supabaseAnswers(h, 429);
    expect((await appSignIn(post("sign-in", { email: OWNER }), h.setup, lim)).status).toBe(204);
  });

  it("OA-5: a person without a workspace gets no session", async () => {
    const h = createLiveHarness(), lim = sharedLimiterStore().limiter(), email = "new@example.com";
    h.users.push({ id: randomUUID(), email, appMetadata: {} });
    await appSignIn(post("sign-in", { email }), h.setup, lim);
    const res = await appVerify(post("verify", { email, code: h.gotrue.lastCode(email)! }), h.setup, lim);
    expect(await answer(res)).toEqual([403, "no_workspace"]);
    expect(h.store.sessions.size).toBe(0);
  });

  it("OA-6: refresh renews the session, and only a refusal ends it", async () => {
    const h = createLiveHarness(), { session } = await signedIn(h);
    const next = await appRefresh(post("refresh", { refreshToken: session.refreshToken }), h.setup);
    const renewed = appSessionSchema.parse(await next.json());
    expect([next.status, renewed.refreshToken === session.refreshToken]).toEqual([200, false]);
    expect(await answer(await appRefresh(post("refresh", { refreshToken: "0".repeat(32) }), h.setup))).toEqual([401, "signed_out"]);
    for (const status of [401, 404, 429, 500, 503, 200, null]) {
      const down = createLiveHarness(); supabaseAnswers(down, status);
      expect(await answer(await appRefresh(post("refresh", { refreshToken: renewed.refreshToken }), down.setup)), String(status)).toEqual([502, "unavailable"]);
    }
  });

  it("OA-7: sign-out ends this session only, again is fine, and a failure says so", async () => {
    const h = createLiveHarness(), { session } = await signedIn(h), other = await h.gotrue.signIn(h.owner);
    supabaseAnswers(h, 503, "/auth/v1/logout");
    const working = h.config.fetch!;
    expect(await answer(await appSignOut(post("sign-out", { refreshToken: other.refreshToken }), h.setup))).toEqual([502, "unavailable"]);
    h.config.fetch = async (input, init) => new URL(String(input)).origin === "http://supabase.test" ? h.gotrue.fetch(input, init) : working(input, init);
    for (let i = 0; i < 2; i++) expect((await appSignOut(post("sign-out", { refreshToken: session.refreshToken }), h.setup)).status).toBe(204);
    expect([...h.store.sessions.keys()]).toEqual([other.sessionId]);
  });

  it("OA-1: refuses other methods, types and sizes, and says when the server is not set up", async () => {
    const h = createLiveHarness(), lim = sharedLimiterStore().limiter();
    expect((await appRefresh(new Request(`${ORIGIN}/api/app/refresh`), h.setup)).status).toBe(405);
    expect((await appRefresh(post("refresh", {}, { "Content-Type": "text/plain" }), h.setup)).status).toBe(415);
    const big = new Request(`${ORIGIN}/api/app/sign-in`, {
      method: "POST", body: chunkedBody(chunks(3, 1024)).stream, headers: { "Content-Type": "application/json" }, duplex: "half" } as RequestInit);
    expect((await appSignIn(big, h.setup, lim)).status).toBe(413);
    expect(await answer(await appSignIn(post("sign-in", { email: "no" }), h.setup, lim))).toEqual([400, "invalid_email"]);
    expect((await appRefresh(post("refresh", {}), null)).status).toBe(404);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await appRefresh(post("refresh", {}), { ok: false, problem: "test" })).status).toBe(503);
  });
});
