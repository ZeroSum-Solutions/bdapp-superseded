// In-process Etsy, Klaviyo, Shippo and Faire for the oauth tier (C-35..C-42). Every body here is written by hand
// from the fields our projections name, with buyer details added so that a leak shows. Synthetic data only.
import { createHash } from "node:crypto";
import type { OauthToolkit } from "@zs/contracts";
import type { OauthClient } from "../../src/index.js";

export const OAUTH_CLIENTS: Readonly<Record<OauthToolkit, OauthClient>> = {
  etsy: { id: "etsy-client-1", secret: "etsy-secret-1" }, klaviyo: { id: "klaviyo-client-1", secret: "klaviyo-secret-1" },
  shippo: { id: "shippo-client-1", secret: "shippo-secret-1" }, faire: { id: "faire-client-1", secret: "faire-secret-1" },
};
/** None of these may ever come back from a tool. */
export const BUYER = { name: "Ada Lovelace", email: "ada@example.com", street: "1 Analytical Way", message: "please gift wrap" };
export interface FakeOauthCall {
  readonly toolkit: OauthToolkit; readonly step: "token" | "revoke" | "read"; readonly method: string; readonly url: URL;
  readonly body: Readonly<Record<string, unknown>>; readonly headers: Headers; readonly redirect: string | undefined;
}
export type FakeStep = "exchange" | "refresh" | "revoke" | "read";
interface Override { step: FakeStep; path?: RegExp; status?: number; body?: unknown; headers?: Record<string, string>; throws?: boolean; times: number }
interface Code { toolkit: OauthToolkit; challenge: string | null; redirect: string; used: boolean }
interface Token { toolkit: OauthToolkit; live: boolean; pair: number }

const TOKEN: Readonly<Record<string, [OauthToolkit, "token" | "revoke"]>> = {
  "https://openapi.etsy.com/v3/public/oauth/token": ["etsy", "token"], "https://openapi.etsy.com/v3/public/oauth/revoke": ["etsy", "revoke"],
  "https://a.klaviyo.com/oauth/token": ["klaviyo", "token"], "https://a.klaviyo.com/oauth/revoke": ["klaviyo", "revoke"],
  "https://goshippo.com/oauth/access_token": ["shippo", "token"],
  "https://www.faire.com/api/external-api-oauth2/token": ["faire", "token"], "https://www.faire.com/api/external-api-oauth2/revoke": ["faire", "revoke"],
};
const API: Readonly<Record<string, OauthToolkit>> = {
  "https://openapi.etsy.com": "etsy", "https://a.klaviyo.com": "klaviyo", "https://api.goshippo.com": "shippo", "https://www.faire.com": "faire",
};
const basic = (c: OauthClient) => Buffer.from(`${c.id}:${c.secret}`).toString("base64");
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const etsyReceipt = {
  receipt_id: 4001, status: "Paid", is_paid: true, is_shipped: true, created_timestamp: 1_793_880_000, updated_timestamp: 1_793_890_000,
  name: BUYER.name, buyer_email: BUYER.email, first_line: BUYER.street, message_from_buyer: BUYER.message, gift_message: BUYER.message,
  grandtotal: { amount: 5900, divisor: 100, currency_code: "USD" },
  transactions: [{ title: "Enamel mug", quantity: 2, price: { amount: 2700, divisor: 100, currency_code: "USD" }, buyer_user_id: 9 }],
  shipments: [{ carrier_name: "usps", tracking_code: "9400100", shipment_notification_timestamp: 1_793_885_000 }],
};
const faireOrder = {
  id: "bo_abc123", display_id: "ABC123", state: "NEW", created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-02T10:00:00Z",
  ship_after: null, expected_ship_date: null, retailer_id: "r_77", address: { name: BUYER.name, address1: BUYER.street },
  customer: { first_name: BUYER.name }, notes: BUYER.message, payout_costs: { commission_bps: 1500 },
  items: [{ product_name: "Candle", variant_name: "Fig", sku: "C-1", quantity: 6, state: "NEW", price: { amount_minor: 900, currency: "USD" } }],
  shipments: [{ carrier: "UPS", tracking_code: "1Z999", shipping_label_url: "https://labels.example.test/x" }],
};
const named = (id: string, name: string) => ({ id, attributes: { name, created: "2026-10-01T00:00:00Z", updated: "2026-10-02T00:00:00Z" } });

export class FakeOauth {
  readonly calls: FakeOauthCall[] = [];
  readonly tokens = new Map<string, Token>();
  readonly refreshes = new Map<string, Token>();
  readonly reads: Record<string, unknown> = {
    "/v3/application/users/me": { user_id: 5, shop_id: 77 },
    "/v3/application/shops/77": { shop_id: 77, shop_name: "HatcheryGoods", vacation_message: BUYER.message },
    "/v3/application/shops/77/receipts": { count: 1, results: [etsyReceipt] },
    "/v3/application/shops/77/receipts/4001": etsyReceipt,
    "/api/accounts": { data: [{ id: "Kx12", attributes: { contact_information: { organization_name: "Hatchery Goods", default_sender_email: BUYER.email } } }] },
    "/api/campaigns": { data: [{ id: "cmp1", attributes: { created_at: "2026-10-01T00:00:00Z", updated_at: null, definition: { name: "Fall", archived: false, from_email: BUYER.email } } }] },
    "/api/lists": { data: [{ ...named("l1", "Newsletter") }] },
    "/api/metrics": { data: [named("m1", "Placed Order"), named("m2", "Opened Email"), named("m3", "Clicked Email")] },
    "/carrier_accounts": { results: [{ object_id: "ca1", object_owner: "Owner@Example.com" }] },
    "/transactions": { results: [{ object_id: "tx1", object_owner: BUYER.email, object_created: "2026-10-01T00:00:00Z", status: "SUCCESS",
      tracking_number: "9400", tracking_status: { status: "TRANSIT" }, tracking_url_provider: "https://tools.example.test/9400", eta: null,
      label_url: "https://labels.example.test/x", qr_code_url: "https://labels.example.test/q" }] },
    "/tracks/usps/9400100": { carrier: "usps", tracking_number: "9400100", eta: null, address_to: { city: BUYER.street },
      tracking_status: { status: "DELIVERED", status_date: "2026-10-03T00:00:00Z", status_details: `Signed by ${BUYER.name}` },
      tracking_history: [{ status: "TRANSIT", status_date: "2026-10-02T00:00:00Z", status_details: "In transit" }] },
    "/external-api/v2/brands/profile": { brand_id: "b_brand1", name: "Hatchery Wholesale" },
    "/external-api/v2/orders": { orders: [faireOrder] },
    "/external-api/v2/orders/bo_abc123": faireOrder,
    "/external-api/v2/retailers/public/r_77": { retailer_id: "r_77", name: "Corner Shop", city: "Lisbon" },
  };
  /** Runs before an answer is made: a test can cancel, disconnect or wait here. */
  gate: ((step: FakeStep) => Promise<void>) | null = null;
  private readonly codes = new Map<string, Code>();
  private readonly overrides: Override[] = [];
  private n = 0;

  override(o: Omit<Override, "times"> & { times?: number }): void { this.overrides.push({ times: 1, ...o }); }
  clearOverrides(): void { this.overrides.length = 0; }
  count(step: FakeStep): number {
    return this.calls.filter((c) => (c.step === "token" ? isRefresh(c.body) ? "refresh" : "exchange" : c.step) === step).length;
  }
  /** The owner says yes on the provider's screen: what comes back to the callback. */
  consent(authorizeUrl: string): { code: string; state: string } {
    const url = new URL(authorizeUrl), q = url.searchParams;
    const toolkit = ({ "www.etsy.com": "etsy", "www.klaviyo.com": "klaviyo", "goshippo.com": "shippo", "faire.com": "faire" } as const)[url.hostname as "faire.com"];
    if ((q.get("client_id") ?? q.get("applicationId")) !== OAUTH_CLIENTS[toolkit].id) throw new Error("unknown app");
    const code = `code-${++this.n}`;
    this.codes.set(code, { toolkit, challenge: q.get("code_challenge"), redirect: (q.get("redirect_uri") ?? q.get("redirectUrl"))!, used: false });
    return { code, state: q.get("state")! };
  }
  expireAccess(): void { for (const t of this.tokens.values()) t.live = false; }
  liveTokens(): number { return [...this.tokens.values(), ...this.refreshes.values()].filter((t) => t.live).length; }

  private issue(toolkit: OauthToolkit): Response {
    const pair = ++this.n, access = `${toolkit}-access-${pair}`, refresh = `${toolkit}-refresh-${pair}`;
    this.tokens.set(access, { toolkit, live: true, pair });
    if (toolkit === "shippo") return json(200, { access_token: access, scope: "*", token_type: "bearer" });
    if (toolkit === "faire") return json(200, { access_token: access, token_type: "bearer" });
    this.refreshes.set(refresh, { toolkit, live: true, pair });
    return json(200, { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "bearer" });
  }
  private token(call: FakeOauthCall): Response {
    const { toolkit, body: b, headers } = call, client = OAUTH_CLIENTS[toolkit];
    const authed = toolkit === "etsy" ? b["client_id"] === client.id : toolkit === "klaviyo" ? headers.get("authorization") === `Basic ${basic(client)}`
      : toolkit === "shippo" ? b["client_id"] === client.id && b["client_secret"] === client.secret
        : b["application_token"] === client.id && b["application_secret"] === client.secret;
    if (!authed) return json(401, { error: "invalid_client" });
    if (isRefresh(b)) {
      const old = this.refreshes.get(String(b["refresh_token"]));
      if (!old?.live || old.toolkit !== toolkit) return json(400, { error: "invalid_grant" });
      old.live = false;
      return this.issue(toolkit);
    }
    const code = this.codes.get(String(b["code"] ?? b["authorization_code"])), redirect = b["redirect_uri"] ?? b["redirect_url"];
    if (!code || code.used || code.toolkit !== toolkit || (redirect !== undefined && redirect !== code.redirect)) return json(400, { error: "invalid_grant" });
    if (code.challenge !== null && createHash("sha256").update(String(b["code_verifier"])).digest("base64url") !== code.challenge) return json(400, { error: "invalid_grant" });
    code.used = true;
    return this.issue(toolkit);
  }
  private revoke({ toolkit, body }: FakeOauthCall): Response {
    const given = String(body["token"] ?? body["access_token_o_auth"]), hit = this.tokens.get(given) ?? this.refreshes.get(given);
    if (hit) for (const t of [...this.tokens.values(), ...this.refreshes.values()]) if (t.pair === hit.pair) t.live = false;
    return json(200, toolkit === "klaviyo" ? {} : { success: true });
  }
  private read({ toolkit, url, headers }: FakeOauthCall): Response {
    const token = headers.get("X-FAIRE-OAUTH-ACCESS-TOKEN") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? "", client = OAUTH_CLIENTS[toolkit];
    const app = toolkit === "etsy" ? headers.get("x-api-key") === `${client.id}:${client.secret}`
      : toolkit === "faire" ? headers.get("X-FAIRE-APP-CREDENTIALS") === basic(client) : true;
    const known = this.tokens.get(token);
    if (!app || !known?.live || known.toolkit !== toolkit) return json(401, { error: "unauthorized" });
    return url.pathname in this.reads ? json(200, this.reads[url.pathname]) : json(404, { error: "not found" });
  }
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const at = TOKEN[`${url.origin}${url.pathname}`], toolkit = at?.[0] ?? API[url.origin];
    if (!toolkit) throw new Error(`unexpected host ${url.origin}`);
    const headers = new Headers(init?.headers), raw = typeof init?.body === "string" ? init.body : "";
    const body = headers.get("content-type") === "application/json" ? JSON.parse(raw) as Record<string, unknown> : Object.fromEntries(new URLSearchParams(raw));
    const call: FakeOauthCall = { toolkit, step: at?.[1] ?? "read", method: init?.method ?? "GET", url, body, headers, redirect: init?.redirect };
    this.calls.push(call);
    const step: FakeStep = call.step === "token" ? (isRefresh(body) ? "refresh" : "exchange") : call.step;
    await this.gate?.(step);
    const o = this.overrides.find((x) => x.step === step && x.times > 0 && (!x.path || x.path.test(url.pathname)));
    if (o) { o.times -= 1; if (o.throws) throw new TypeError("network"); return json(o.status ?? 200, o.body ?? {}, o.headers); }
    return call.step === "token" ? this.token(call) : call.step === "revoke" ? this.revoke(call) : this.read(call);
  };
}
const isRefresh = (b: Readonly<Record<string, unknown>>) => b["grant_type"] === "refresh_token";
