// Connections C-37..C-41: Faire external API v2 (developers.faire.com, read 2026-12-26). Read-only wholesale orders.
import { z } from "zod";
import {
  FAIRE_TOOLKIT, ORDER_MAX_SHIPMENTS, faireBuyerIdSchema, faireGetOrderInputSchema, faireListOrdersInputSchema, normalizeAccountLabel, orderStatusSchema,
  trackingCarrierSchema, trackingNumberSchema, type OrderStatus,
} from "@zs/contracts";
import { asObj } from "../../common.js";
import { count, each, idText, limitOf, listOf, lower, readTokens, text } from "./fields.js";
import { jsonPost, type OauthProvider } from "./provider.js";

/** `READ_RETAILER` only where buyer links are on (C-44): nothing else needs it, and Faire has to approve it. */
const scopesOf = (buyerLinks: boolean) => ["READ_BRAND", "READ_ORDERS", "READ_SHIPMENTS", ...(buyerLinks ? ["READ_RETAILER"] : [])];
const OAUTH = "https://www.faire.com/api/external-api-oauth2";
const PAGE = 50, RECENT_MS = 30 * 86_400_000;
const price = z.object({ amount_minor: z.number().int(), currency: text })
  .nullish().transform((v) => (v ? { amountMinor: v.amount_minor, currency: v.currency } : null));
const item = z.object({ product_name: text, variant_name: text, sku: text, quantity: count, price: price.catch(null), state: lower })
  .transform((v) => ({ product: v.product_name, variant: v.variant_name, sku: v.sku, quantity: v.quantity, price: v.price, state: v.state }));
const parcel = z.object({ carrier: text, tracking_code: text }).transform((v) => ({ carrier: v.carrier, trackingNumber: v.tracking_code }));
const order = z.object({
  id: idText, display_id: text, state: lower, created_at: text, updated_at: text, ship_after: text, expected_ship_date: text, retailer_id: text,
  items: z.unknown().optional(), shipments: z.unknown().optional(),
}).transform((v) => ({
  id: v.id, number: v.display_id, status: v.state, createdAt: v.created_at, updatedAt: v.updated_at, shipAfter: v.ship_after,
  expectedShipDate: v.expected_ship_date, retailerId: v.retailer_id, items: each(item, v.items, 250), shipments: each(parcel, v.shipments, 50),
}));

// C-44. What is not named here is dropped at once.
const placedOrder = z.object({
  id: z.string(), display_id: z.string(), retailer_id: faireBuyerIdSchema, state: lower,
  created_at: z.iso.datetime({ offset: true }).transform((v) => new Date(v).toISOString()),
  shipments: z.array(z.object({
    carrier: trackingCarrierSchema.nullable().catch(null), tracking_code: trackingNumberSchema.nullable().catch(null),
  })).nullish(),
});
const PROGRESS: Readonly<Record<string, OrderStatus["progress"]>> = {
  new: "not_shipped", backordered: "not_shipped", pending_retailer_confirmation: "not_shipped", processing: "preparing",
  in_transit: "shipped", delivered: "shipped",
};
function orderStatusOf(o: z.infer<typeof placedOrder>): OrderStatus | undefined {
  const shipments = o.shipments ?? [], state = o.state ?? "", known = Object.hasOwn(PROGRESS, state) ? PROGRESS[state]! : "unknown";
  const p = orderStatusSchema.safeParse({
    name: `#${o.display_id.toUpperCase()}`, placedAt: o.created_at, cancelled: state === "canceled",
    // A shipment beside a state that says nothing has left yet: we do not know which of the two is behind.
    progress: known !== "shipped" && shipments.length > 0 ? "unknown" : known,
    shipments: shipments.slice(0, ORDER_MAX_SHIPMENTS).map((s) => ({
      status: state === "delivered" ? "delivered" : state === "in_transit" ? "shipped" : "unknown",
      parcels: s.carrier === null && s.tracking_code === null ? [] : [{ carrier: s.carrier, trackingNumber: s.tracking_code, trackingUrl: null }],
    })),
    truncated: shipments.length > ORDER_MAX_SHIPMENTS,
  });
  return p.success ? p.data : undefined;
}
const PROFILE = { path: "/external-api/v2/brands/profile" } as const;
const orderIdOf = (number: string) => `bo_${number.toLowerCase()}`;

export const faire: OauthProvider = {
  toolkit: FAIRE_TOOLKIT,
  pkce: false,
  authorizeUrl({ client, redirectUri, state, buyerLinks }) {
    const url = new URL("https://faire.com/oauth2/authorize");
    url.searchParams.set("applicationId", client.id);
    // Faire does not say how several scopes are written: one `scope` each (Known limits, revision 6).
    for (const s of scopesOf(buyerLinks)) url.searchParams.append("scope", s);
    url.searchParams.set("state", state); url.searchParams.set("redirectUrl", redirectUri);
    return url.href;
  },
  // Snake case as in Faire's sample; its field table shows camel case (Known limits, revision 6).
  exchange: ({ client, redirectUri, code, buyerLinks }) => jsonPost(`${OAUTH}/token`, {
    application_token: client.id, application_secret: client.secret, redirect_url: redirectUri, scope: scopesOf(buyerLinks),
    grant_type: "AUTHORIZATION_CODE", authorization_code: code,
  }),
  tokens: readTokens,
  refresh: null,
  revoke: {
    request: ({ client, access }) => jsonPost(`${OAUTH}/revoke`, {
      application_token: client.id, application_secret: client.secret, access_token_o_auth: access,
    }),
    confirms: (data) => [true, "true"].includes(asObj(data)?.["success"] as string | boolean),
  },
  api: { origin: "https://www.faire.com", paths: [
    /^\/external-api\/v2\/brands\/profile$/, /^\/external-api\/v2\/orders(?:\/bo_[a-z0-9]{1,40})?$/, /^\/external-api\/v2\/retailers\/public\/r_[A-Za-z0-9]{1,62}$/,
  ] },
  headers: ({ client, access }) => ({
    "X-FAIRE-APP-CREDENTIALS": Buffer.from(`${client.id}:${client.secret}`).toString("base64"), "X-FAIRE-OAUTH-ACCESS-TOKEN": access,
  }),
  async identity(read) {
    const p = z.object({ brand_id: z.string().regex(/^b_[A-Za-z0-9]{1,60}$/), name: z.string().min(1).max(500) })
      .safeParse(await read(PROFILE));
    return p.success ? { externalAccountId: p.data.brand_id, name: p.data.name, domain: "faire.com" } : undefined;
  },
  orderLookup: {
    known: (number) => /^[A-Z0-9]{1,40}$/.test(number),
    order: (number) => ({ path: `/external-api/v2/orders/${orderIdOf(number)}` }),
    account: () => PROFILE,
    isAccount: (data, brand) => asObj(data)?.["brand_id"] === brand,
    read(data, number) {
      const p = placedOrder.safeParse(data), id = orderIdOf(number);
      const order = p.success && p.data.id === id && p.data.display_id.toUpperCase() === number ? orderStatusOf(p.data) : undefined;
      return order && { placedBy: p.data!.retailer_id, orderId: id, order };
    },
    same: (placedBy, asked) => placedBy === asked,
    buyer: {
      read: (id) => ({ path: `/external-api/v2/retailers/public/${id}` }),
      name(data, id) {
        const p = z.object({ retailer_id: z.literal(id), name: z.string().max(2000) }).safeParse(data);
        return (p.success ? normalizeAccountLabel(p.data.name) : null) ?? undefined;
      },
    },
  },
  tools: [
    {
      name: "faire_list_orders", input: faireListOrdersInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["orders"],
      // Faire answers oldest first and takes no direction, so the range starts recent and `more` says newer orders were left out.
      read: (input, _account, now) => ({ path: "/external-api/v2/orders", query: {
        limit: PAGE, sort_by: "CREATED_AT",
        created_at_min: typeof input["createdAfter"] === "string" ? input["createdAfter"] : new Date(now.getTime() - RECENT_MS).toISOString(),
      } }),
      project(data, input) {
        const page = listOf(order, data, "orders", PAGE), size = asObj(data)?.["orders"];
        if (!page) return undefined;
        page.sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || 0);
        return { orders: page.slice(0, limitOf(input, PAGE)), more: Array.isArray(size) && size.length >= PAGE };
      },
    },
    {
      name: "faire_get_order", input: faireGetOrderInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["order", "items"],
      read: (input) => ({ path: `/external-api/v2/orders/${String(input["orderId"])}` }),
      project: (data) => { const p = order.safeParse(data); return p.success ? { order: p.data } : undefined; },
    },
  ],
};
