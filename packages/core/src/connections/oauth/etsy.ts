// Connections C-37..C-41: Etsy Open API v3 (developers.etsy.com, read 2026-12-26).
import { z } from "zod";
import {
  ETSY_TOOLKIT, ORDER_MAX_SHIPMENTS, contactEmailInputSchema, etsyGetOrderInputSchema, etsyListOrdersInputSchema, orderStatusSchema, trackingCarrierSchema,
  trackingNumberSchema, type OrderStatus,
} from "@zs/contracts";
import { asObj } from "../../common.js";
import { count, dateWindow, each, epoch, flag, idText, limitOf, listOf, lower, readRenewableTokens, text } from "./fields.js";
import { authorizeAddress, formPost, type OauthProvider } from "./provider.js";

// Etsy's reference names this host for the token call; its guide names api.etsy.com (Known limits, revision 6).
const TOKEN_URL = "https://openapi.etsy.com/v3/public/oauth/token";
const REVOKE_URL = "https://openapi.etsy.com/v3/public/oauth/revoke";
const EARLIEST_S = 946_684_800;

const money = z.object({ amount: z.number().int(), divisor: z.number().int().positive().max(1_000_000), currency_code: z.string().max(8) })
  .nullish().transform((v) => {
    if (!v) return null;
    const digits = Math.round(Math.log10(v.divisor));
    return { amount: 10 ** digits === v.divisor ? (v.amount / v.divisor).toFixed(digits) : String(v.amount / v.divisor), currency: v.currency_code };
  });
const item = z.object({ title: text, quantity: count, price: money.catch(null) });
const parcel = z.object({ carrier_name: text, tracking_code: text, shipment_notification_timestamp: epoch })
  .transform((v) => ({ carrier: v.carrier_name, trackingNumber: v.tracking_code, shippedAt: v.shipment_notification_timestamp }));
const receipt = z.object({
  receipt_id: idText, status: lower, is_paid: flag, is_shipped: flag, created_timestamp: epoch, updated_timestamp: epoch,
  grandtotal: money.catch(null), transactions: z.unknown().optional(), shipments: z.unknown().optional(),
}).transform((v) => ({
  id: v.receipt_id, status: v.status, paid: v.is_paid, shipped: v.is_shipped, createdAt: v.created_timestamp, updatedAt: v.updated_timestamp,
  total: v.grandtotal, items: each(item, v.transactions, 250), shipments: each(parcel, v.shipments, 50),
}));
const STATUS_QUERY = {
  any: {}, unshipped: { was_paid: true, was_shipped: false, was_canceled: false }, shipped: { was_shipped: true }, canceled: { was_canceled: true },
} as const;

const shopPath = (shop: string) => `/v3/application/shops/${shop}`;

// C-43. Etsy has no way to ask for less than the whole receipt: what is not named here is dropped at once.
const placedOrder = z.object({
  receipt_id: idText, buyer_email: z.string().max(1000).nullable(), status: lower, is_shipped: flag, created_timestamp: epoch,
  transactions: z.array(z.object({ is_digital: flag })).nullish(),
  shipments: z.array(z.object({
    carrier_name: trackingCarrierSchema.nullable().catch(null), tracking_code: trackingNumberSchema.nullable().catch(null), shipment_notification_timestamp: epoch,
  })).nullish(),
});
type PlacedOrder = z.infer<typeof placedOrder>;
function progressOf({ status, is_shipped: shipped, transactions, shipments }: PlacedOrder): OrderStatus["progress"] {
  const items = transactions ?? [], sent = (shipments ?? []).length > 0;
  if (!sent && items.length > 0 && items.every((i) => i.is_digital === true)) return "no_shipping_needed";
  if (shipped === true) return "shipped";
  if (shipped === null || sent || status === "fully refunded") return "unknown";
  return items.some((i) => i.is_digital === false) ? "not_shipped" : "unknown";
}
function orderStatusOf(o: PlacedOrder): OrderStatus | undefined {
  const shipments = o.shipments ?? [];
  const p = orderStatusSchema.safeParse({
    name: `#${o.receipt_id}`, placedAt: o.created_timestamp, cancelled: o.status === "canceled", progress: progressOf(o),
    shipments: shipments.slice(0, ORDER_MAX_SHIPMENTS).map((s) => ({
      status: o.is_shipped === true || s.shipment_notification_timestamp !== null ? "shipped" : "unknown",
      parcels: s.carrier_name === null && s.tracking_code === null ? [] : [{ carrier: s.carrier_name, trackingNumber: s.tracking_code, trackingUrl: null }],
    })),
    truncated: shipments.length > ORDER_MAX_SHIPMENTS,
  });
  return p.success ? p.data : undefined;
}

export const etsy: OauthProvider = {
  toolkit: ETSY_TOOLKIT,
  pkce: true,
  authorizeUrl: ({ client, redirectUri, state, challenge }) => authorizeAddress("https://www.etsy.com/oauth/connect", {
    response_type: "code", client_id: client.id, redirect_uri: redirectUri, scope: "shops_r transactions_r", state,
    code_challenge: challenge, code_challenge_method: "S256",
  }),
  exchange: ({ client, redirectUri, code, verifier }) => formPost(TOKEN_URL, {
    grant_type: "authorization_code", client_id: client.id, redirect_uri: redirectUri, code, code_verifier: verifier,
  }),
  tokens: readRenewableTokens,
  refresh: ({ client, refresh }) => formPost(TOKEN_URL, { grant_type: "refresh_token", client_id: client.id, refresh_token: refresh }),
  revoke: {
    // Ending either token ends both; the refresh token is the one that still works after an hour.
    request: ({ client, access, refresh }) => formPost(REVOKE_URL, {
      token: refresh ?? access, token_type_hint: refresh ? "refresh_token" : "access_token", client_id: client.id,
    }),
    confirms: (data) => asObj(data)?.["success"] === true,
  },
  api: {
    origin: "https://openapi.etsy.com",
    paths: [/^\/v3\/application\/users\/me$/, /^\/v3\/application\/shops\/[1-9][0-9]{0,19}$/, /^\/v3\/application\/shops\/[1-9][0-9]{0,19}\/receipts(?:\/[1-9][0-9]{0,19})?$/],
  },
  headers: ({ client, access }) => ({ "x-api-key": `${client.id}:${client.secret}`, authorization: `Bearer ${access}` }),
  async identity(read) {
    const me = z.object({ shop_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).safeParse(await read({ path: "/v3/application/users/me" }));
    if (!me.success) return undefined;
    const shop = z.object({ shop_id: z.literal(me.data.shop_id), shop_name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,59}$/) })
      .safeParse(await read({ path: `/v3/application/shops/${me.data.shop_id}` }));
    return shop.success
      ? { externalAccountId: String(shop.data.shop_id), name: shop.data.shop_name, domain: `${shop.data.shop_name.toLowerCase()}.etsy.com` } : undefined;
  },
  orderLookup: {
    known: (number) => /^[1-9][0-9]{0,19}$/.test(number),
    order: (number, shop) => ({ path: `${shopPath(shop)}/receipts/${number}` }),
    account: (shop) => ({ path: shopPath(shop) }),
    isAccount: (data, shop) => String(asObj(data)?.["shop_id"]) === shop,
    read(data, number) {
      const p = placedOrder.safeParse(data), order = p.success && p.data.receipt_id === number ? orderStatusOf(p.data) : undefined;
      return order && { placedBy: p.data!.buyer_email, orderId: number, order };
    },
    same(placedBy, asked) {
      const buyer = contactEmailInputSchema.safeParse(placedBy), wanted = contactEmailInputSchema.safeParse(asked);
      return buyer.success && wanted.success && buyer.data === wanted.data;
    },
  },
  tools: [
    {
      name: "etsy_list_orders", input: etsyListOrdersInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["orders"],
      read(input, account, now) {
        const { start, end } = dateWindow(input, now), seconds = (d: Date) => Math.max(EARLIEST_S, Math.floor(d.getTime() / 1000));
        const status = (input["status"] ?? "any") as keyof typeof STATUS_QUERY;
        return { path: `/v3/application/shops/${account.externalAccountId}/receipts`, query: {
          min_created: seconds(start), max_created: seconds(end), limit: limitOf(input, 50), sort_on: "created", sort_order: "desc", ...STATUS_QUERY[status],
        } };
      },
      project: (data) => { const orders = listOf(receipt, data, "results", 50); return orders && { orders }; },
    },
    {
      name: "etsy_get_order", input: etsyGetOrderInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["order", "items"],
      read: (input, account) => ({ path: `/v3/application/shops/${account.externalAccountId}/receipts/${String(input["orderId"])}` }),
      project: (data) => { const p = receipt.safeParse(data); return p.success ? { order: p.data } : undefined; },
    },
  ],
};
