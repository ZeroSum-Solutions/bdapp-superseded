// The oauth tier over HTTP and its environment (connections.md C-35, C-36, C-42).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONNECT_ATTEMPT_HEADER as ATT, CONNECT_BROWSER_KEY_HEADER as BRK, CONNECT_GRANT_HEADER as GRT, type OauthToolkit,
} from "@zs/contracts";
import { browserBindingFor, createLocalConnectorPort, createLocalStubSessionCheck, createOauthWorker } from "@zs/core";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { parseConnectionsApiEnv } from "../src/connections/api-env.js";
import { parseConnectionsEnv, parseOauthEnv } from "../src/connections/config.js";
import { api, checkBadEnv } from "./api-test-kit.js";
import { clock, createApiHarness, NOW, ORIGIN, SECRET, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
import { FakeOauth, OAUTH_CLIENTS } from "../../../packages/core/test/connections/fake-oauth.js";
import { CALLBACK_URL, makeClock, makeWorker, NATIVE_TIER_STUB } from "../../../packages/core/test/connections/harness.js";
import { parseSealKeys } from "../../../packages/core/src/shopify/seal.js";

const STATE = ["conn", "state", "e".repeat(32)].join("-"), INTERNAL = ["conn", "internal", "f".repeat(32)].join("-");
const RETURN_URL = "https://app.haldenrowe.example/account/connections", CP = "/v1/connections";
const KEY = randomBytes(32).toString("base64url"), TOKEN_KEY = Buffer.alloc(32, 7).toString("base64"), OLD_KEY = Buffer.alloc(32, 9).toString("base64");
const BODY = { browserBinding: browserBindingFor(KEY) };

let h: ApiHarness, staff: MemberSetup, composio: FakeComposio, fake: FakeOauth;
const build = (oauthToolkits?: readonly OauthToolkit[], on = true): App => {
  const time = makeClock(Date.parse(NOW));
  const oauth = createOauthWorker({
    service: (work) => asService(h.database.servicePool, work), newId: randomUUID, clock: time, sleep: async () => undefined, fetch: fake.fetch,
    config: { clients: OAUTH_CLIENTS, sealKeys: parseSealKeys({ current: TOKEN_KEY, currentId: "k1" }), callbackUrl: CALLBACK_URL },
  });
  return createApp({
    verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
    clock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    ...(on ? { connections: {
      connector: createLocalConnectorPort(makeWorker(h.database, composio, time, {}, [], NATIVE_TIER_STUB, oauth)),
      stateSecrets: { current: STATE }, returnUrl: RETURN_URL, limiter: { take: async () => ({ ok: true as const }) },
      orderReplies: false, ...(oauthToolkits ? { oauthToolkits } : {}),
    } } : {}),
  });
};
beforeAll(async () => {
  h = await createApiHarness({ clock });
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
}, 120_000);
afterAll(async () => { await h?.close(); });
beforeEach(async () => {
  for (const t of ["connection_credentials", "connection_oauth_attempts", "connections", "connection_attempts", "rate_limit_buckets"])
    await h.database.pool.query(`DELETE FROM ${t}`);
  composio = new FakeComposio(); fake = new FakeOauth();
});
const start = async (app: App, toolkit: string) => {
  const res = await api(app, h.a.token).post(`${CP}/${toolkit}/connect`, BODY, { key: null });
  return { res, attempt: res.headers.get(ATT) ?? "" };
};
const callback = (app: App, attempt: string, query: Record<string, string>, key = KEY) =>
  app.request(`/oauth/connections/callback?${new URLSearchParams(query)}`, { headers: { [ATT]: attempt, [BRK]: key } });
const landed = (res: Response) => {
  const url = new URL(res.headers.get("location")!);
  return [res.status, url.searchParams.get("connection"), url.searchParams.get("reason")];
};

describe("the oauth tier over HTTP (C-35, C-36, C-42)", () => {
  it("lists what is offered to owners only", async () => {
    const app = build(["etsy", "faire"]);
    const own = await api(app, h.a.token).get(`${CP}/offered`);
    expect([own.status, own.body]).toEqual([200, { toolkits: ["etsy", "faire"] }]);
    expect((await api(app, staff.token).get(`${CP}/offered`)).status).toBe(403);
    expect((await api(build(), h.a.token).get(`${CP}/offered`)).body).toEqual({ toolkits: [] });
    expect((await api(build([], false), h.a.token).get(`${CP}/offered`)).status).toBe(404);
    expect((await start(app, "klaviyo")).res.status).toBe(404);
    expect(fake.calls).toEqual([]);
  });

  it.each([["etsy", "code"], ["faire", "authorizationCode"]] as const)("%s comes back with `%s` and connects", async (toolkit, name) => {
    const app = build([toolkit]), { res, attempt } = await start(app, toolkit);
    expect(res.status).toBe(200);
    const { code, state } = fake.consent((res.body as { authorizeUrl: string }).authorizeUrl);
    const back = await callback(app, attempt, { [name]: code, state }), grant = back.headers.get(GRT) ?? "";
    expect(landed(back)).toEqual([303, "confirm", null]);
    // Neither the code nor the grant travels on in the address.
    expect(back.headers.get("location")).not.toContain(code); expect(back.headers.get("location")).not.toContain(grant);
    const pending = await api(app, h.a.token).req("GET", `${CP}/pending`, { headers: { [GRT]: grant } });
    expect([pending.status, (pending.body as { toolkit: string }).toolkit]).toEqual([200, toolkit]);
    const done = await api(app, h.a.token).req("POST", `${CP}/confirm`, {
      headers: { [GRT]: grant }, body: { grantId: (pending.body as { grantId: string }).grantId } });
    expect([done.status, done.body]).toEqual([expect.any(Number), expect.objectContaining({ tier: "oauth", toolkit, status: "active" })]);
    expect(composio.calls).toEqual([]);
  });

  it("answers a refusal at the provider, a wrong state and another browser without exchanging a code", async () => {
    const app = build(["etsy"]), one = await start(app, "etsy");
    const c1 = fake.consent((one.res.body as { authorizeUrl: string }).authorizeUrl);
    expect(landed(await callback(app, one.attempt, { error: "access_denied", state: c1.state }))).toEqual([303, "error", "not_connected"]);
    const two = await start(app, "etsy"), c2 = fake.consent((two.res.body as { authorizeUrl: string }).authorizeUrl);
    expect(landed(await callback(app, two.attempt, { code: c2.code, state: "x".repeat(43) }))).toEqual([303, "error", "attempt_changed"]);
    expect((await callback(app, two.attempt, c2, randomBytes(32).toString("base64url"))).headers.get(GRT)).toBeNull();
    expect(fake.count("exchange")).toBe(0);
  });
});

describe("the oauth tier's environment (C-42)", () => {
  const API = { CONNECTIONS_WORKER_URL: "https://workers.haldenrowe.example", CONNECTIONS_ENV: "preview",
    CONNECTIONS_INTERNAL_SECRET: INTERNAL, CONNECTIONS_STATE_SECRET: STATE, CONNECTIONS_RETURN_URL: RETURN_URL };
  const APP = { ETSY_CLIENT_ID: "etsy-key", ETSY_CLIENT_SECRET: ["test", "etsy", "s".repeat(20)].join("-"),
    CONNECTIONS_TOKEN_KEY: TOKEN_KEY, CONNECTIONS_TOKEN_KEY_ID: "k1" };
  const message = (vars: Record<string, string>) => {
    try { parseOauthEnv(vars); } catch (e) { return (e as Error).message; }
    throw new Error("expected a refusal");
  };

  it("reads the offered list on the API", () => {
    const list = (v: string) => parseConnectionsApiEnv({ ...API, CONNECTIONS_OAUTH_TOOLKITS: v })?.oauthToolkits;
    expect([list(""), list("etsy"), list("etsy, faire")]).toEqual([[], ["etsy"], ["etsy", "faire"]]);
    expect(parseConnectionsApiEnv({ CONNECTIONS_OAUTH_TOOLKITS: "etsy" })).toBeNull();
    expect(() => parseConnectionsApiEnv({ CONNECTIONS_OAUTH_TOOLKITS: "etsy,amazon" })).toThrow("CONNECTIONS_OAUTH_TOOLKITS");
    checkBadEnv(parseConnectionsApiEnv, API, [[{ CONNECTIONS_OAUTH_TOOLKITS: "etsy,amazon" }, "CONNECTIONS_OAUTH_TOOLKITS"]]);
  });

  it("reads the apps and the token key on the worker", () => {
    expect(parseOauthEnv({})).toBeNull();
    expect(parseOauthEnv(APP)?.clients).toEqual({ etsy: { id: APP.ETSY_CLIENT_ID, secret: APP.ETSY_CLIENT_SECRET } });
    expect(parseOauthEnv({ CONNECTIONS_TOKEN_KEY: TOKEN_KEY, CONNECTIONS_TOKEN_KEY_ID: "k1" })?.clients).toEqual({});
    expect(parseOauthEnv({ ...APP, CONNECTIONS_TOKEN_KEY_PREVIOUS: OLD_KEY, CONNECTIONS_TOKEN_KEY_PREVIOUS_ID: "k0" })).not.toBeNull();
  });

  it("refuses half a configuration and never prints a value", () => {
    const { ETSY_CLIENT_SECRET: _s, ...noSecret } = APP, { CONNECTIONS_TOKEN_KEY: _k, ...noKey } = APP;
    const said = [message(noSecret), message(noKey), message({ ...APP, CONNECTIONS_TOKEN_KEY_PREVIOUS: OLD_KEY }),
      message({ ...APP, CONNECTIONS_TOKEN_KEY: "short" })];
    for (const [i, name] of ["ETSY_CLIENT_SECRET", "CONNECTIONS_TOKEN_KEY", "CONNECTIONS_TOKEN_KEY_PREVIOUS_ID", ""].entries()) expect(said[i]).toContain(name);
    expect(() => parseConnectionsEnv(APP)).toThrow(/need the CONNECTIONS_ variables too/);
    for (const text of said) for (const v of [APP.ETSY_CLIENT_SECRET, TOKEN_KEY, OLD_KEY]) expect(text).not.toContain(v);
  });
});
