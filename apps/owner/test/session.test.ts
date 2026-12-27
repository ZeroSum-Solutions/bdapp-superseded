import { APP_REFRESH_PATH, APP_SIGN_OUT_PATH } from "@zs/contracts";
import { describe, expect, it, vi } from "vitest";
import { AuthError, createAuthClient, type AuthClient } from "../src/lib/auth-client";
import { createSession, type SecretStore } from "../src/lib/session";
import type { Fetch } from "../src/lib/request";

const grant = (n: number) => ({ accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresInSeconds: 3600 });
function setup(kept: string | null = null, over: Partial<AuthClient> = {}) {
  let secret = kept, time = 1_000_000, n = 1;
  const store = {
    read: vi.fn(async () => secret), write: vi.fn(async (v: string) => { secret = v; }), clear: vi.fn(async () => { secret = null; }),
  } satisfies SecretStore;
  const auth = {
    sendCode: vi.fn(async () => undefined), verify: vi.fn(async () => grant(1)),
    refresh: vi.fn(async () => grant(++n)), signOut: vi.fn(async () => undefined), ...over,
  };
  return { session: createSession({ auth, store, now: () => time }), auth, store, secret: () => secret, pass: (ms: number) => { time += ms; } };
}
const signedOut = () => Promise.reject(new AuthError("signed_out"));

describe("OA-6 refresh", () => {
  it("counts from the phone's own clock and refreshes before the token ends", async () => {
    const t = setup();
    await t.session.verify("a@example.com", "123456");
    t.pass(3_500_000);
    expect(await t.session.accessToken()).toBe("access-1");
    t.pass(50_000);
    expect(await t.session.accessToken()).toBe("access-2");
    expect(t.auth.refresh).toHaveBeenCalledExactlyOnceWith("refresh-1");
    expect(t.secret()).toBe("refresh-2");
  });
  it("sends one refresh at a time", async () => {
    const t = setup("refresh-1");
    await t.session.restore();
    expect(await Promise.all([t.session.accessToken(), t.session.accessToken(), t.session.accessToken()])).toEqual(Array(3).fill("access-2"));
    expect(t.auth.refresh).toHaveBeenCalledTimes(1);
  });
  it("replaces a token that the API refused, but not one that is newer than it", async () => {
    const t = setup();
    await t.session.verify("a@example.com", "123456");
    expect(await t.session.accessToken("access-1")).toBe("access-2");
    expect(await t.session.accessToken("access-1")).toBe("access-2");
    expect(t.auth.refresh).toHaveBeenCalledTimes(1);
  });
  it("forgets the session on signed_out, and says that it ended", async () => {
    const t = setup("refresh-1", { refresh: signedOut });
    await t.session.restore();
    await expect(t.session.accessToken()).rejects.toMatchObject({ kind: "unauthorized" });
    expect(t.session.state()).toEqual({ status: "signed_out", ended: true, unsaved: false });
    expect(t.secret()).toBeNull();
  });
  it.each([["offline", "network"], ["unavailable", "server"], ["rate_limited", "rate_limited"]] as const)("keeps the session on %s", async (reason, kind) => {
    const t = setup("refresh-1", { refresh: () => Promise.reject(new AuthError(reason)) });
    await t.session.restore();
    await expect(t.session.accessToken()).rejects.toMatchObject({ kind });
    expect(t.session.state().status).toBe("signed_in");
    expect(t.secret()).toBe("refresh-1");
  });
});

describe("OA-7, OA-8 on the phone", () => {
  it("writes only the refresh token", async () => {
    const t = setup();
    await t.session.verify("a@example.com", "123456");
    expect(t.store.write.mock.calls).toEqual([["refresh-1"]]);
  });
  it("says when the phone could not keep a new sign-in, until a later write works", async () => {
    const t = setup();
    t.store.write.mockRejectedValueOnce(new Error("keychain"));
    await t.session.verify("a@example.com", "123456");
    expect(t.session.state()).toEqual({ status: "signed_in", ended: false, unsaved: true });
    await t.session.accessToken("access-1");
    expect([t.session.state().unsaved, t.secret()]).toEqual([false, "refresh-2"]);
  });
  it("sign-out clears the store once the server has ended the session", async () => {
    const t = setup("refresh-1");
    await t.session.restore();
    await t.session.signOut();
    expect(t.auth.signOut).toHaveBeenCalledExactlyOnceWith("refresh-1");
    expect([t.session.state(), t.secret()]).toEqual([{ status: "signed_out", ended: false, unsaved: false }, null]);
  });
  it("stays signed in when the sign-out did not work", async () => {
    const t = setup("refresh-1", { signOut: () => Promise.reject(new AuthError("unavailable")) });
    await t.session.restore();
    await expect(t.session.signOut()).rejects.toMatchObject({ reason: "unavailable" });
    expect([t.session.state().status, t.secret()]).toEqual(["signed_in", "refresh-1"]);
  });
  it("work of one sign-in ends with it, and does nothing as whoever signs in next", async () => {
    const t = setup();
    await t.session.verify("a@example.com", "123456");
    const first = t.session.bound();
    expect(await first.accessToken()).toBe("access-1");
    expect(await first.accessToken("access-1")).toBe("access-2"); // A refresh is the same sign-in.
    await t.session.signOut();
    await t.session.verify("b@example.com", "123456");
    await expect(first.accessToken()).rejects.toMatchObject({ kind: "unauthorized" });
    await first.signOut();
    expect([t.session.state().status, vi.mocked(t.auth.signOut).mock.calls.length]).toEqual(["signed_in", 1]);
    const second = t.session.bound();
    expect(await second.accessToken()).toBe("access-1");
    await second.signOut();
    expect([t.session.state(), t.secret(), vi.mocked(t.auth.signOut).mock.calls.length])
      .toEqual([{ status: "signed_out", ended: false, unsaved: false }, null, 2]);
  });
  it("sign-out waits for a refresh and ends the session with the newest token", async () => {
    let answer = (_: ReturnType<typeof grant>) => {};
    const t = setup("refresh-1", { refresh: () => new Promise((r) => { answer = r; }) });
    await t.session.restore();
    const token = t.session.accessToken(), out = t.session.signOut();
    answer(grant(2));
    await Promise.all([token, out]);
    expect(t.auth.signOut).toHaveBeenCalledExactlyOnceWith("refresh-2");
    expect(t.secret()).toBeNull();
    await expect(t.session.accessToken()).rejects.toMatchObject({ kind: "unauthorized" });
  });
  it("a store that cannot be read says nothing about the session", async () => {
    const t = setup("refresh-1");
    t.store.read.mockRejectedValueOnce(new Error("locked"));
    await t.session.restore();
    expect(t.session.state().status).toBe("unreadable");
    await t.session.restore();
    expect(t.session.state().status).toBe("signed_in");
  });
});

describe("the sign-in routes", () => {
  const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const fetch = vi.fn<Fetch>(async () => new Response(body === null ? null : JSON.stringify(body), { status, headers }));
    return { fetch, auth: createAuthClient({ baseUrl: "https://app.test", fetch }) };
  };
  it("takes signed_out only from a 401", async () => {
    await expect(answering(401, { error: "signed_out" }).auth.refresh("r")).rejects.toMatchObject({ reason: "signed_out" });
    await expect(answering(502, { error: "signed_out" }).auth.refresh("r")).rejects.toMatchObject({ reason: "unavailable" });
    await expect(answering(401, "a proxy's page").auth.refresh("r")).rejects.toMatchObject({ reason: "unavailable" });
  });
  it("tells no answer from a bad one, and how long to wait", async () => {
    const auth = createAuthClient({ baseUrl: "https://app.test", fetch: () => Promise.reject(new TypeError("Network request failed")) });
    await expect(auth.sendCode("a@example.com")).rejects.toMatchObject({ reason: "offline" });
    await expect(answering(429, { error: "rate_limited" }, { "Retry-After": "90" }).auth.sendCode("a@example.com"))
      .rejects.toMatchObject({ reason: "rate_limited", retryAfterSeconds: 90 });
  });
  it("sends the token in the body, with no cookie", async () => {
    const t = answering(204, null);
    await t.auth.signOut("refresh-1");
    const [url, init] = t.fetch.mock.calls[0]!;
    expect([url, init.body, init.credentials]).toEqual([`https://app.test${APP_SIGN_OUT_PATH}`, '{"refreshToken":"refresh-1"}', "omit"]);
    expect(APP_REFRESH_PATH).not.toBe(APP_SIGN_OUT_PATH);
  });
});
