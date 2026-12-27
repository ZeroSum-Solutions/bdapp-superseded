import { z } from "zod";
import { instantSchema, intRange, obj } from "./primitives.js";

/** Toolkits on the oauth tier (connections.md C-35..C-42): names, tool inputs and the words an owner reads. */
export const ETSY_TOOLKIT = "etsy";
export const KLAVIYO_TOOLKIT = "klaviyo";
export const SHIPPO_TOOLKIT = "shippo";
export const FAIRE_TOOLKIT = "faire";
export const OAUTH_TOOLKITS = Object.freeze([ETSY_TOOLKIT, KLAVIYO_TOOLKIT, SHIPPO_TOOLKIT, FAIRE_TOOLKIT] as const);
export type OauthToolkit = (typeof OAUTH_TOOLKITS)[number];
export const oauthToolkitSchema = z.enum(OAUTH_TOOLKITS);
export const isOauthToolkit = (toolkit: string): toolkit is OauthToolkit => (OAUTH_TOOLKITS as readonly string[]).includes(toolkit);

const MAX_RANGE_MS = 92 * 24 * 60 * 60 * 1000;
const range = { createdAfter: instantSchema.optional(), createdBefore: instantSchema.optional() };
const limit = intRange(1, 50).optional();
const inRange = (v: { createdAfter?: string | undefined; createdBefore?: string | undefined }) => {
  if (!v.createdAfter || !v.createdBefore) return true;
  const span = Date.parse(v.createdBefore) - Date.parse(v.createdAfter);
  return span > 0 && span <= MAX_RANGE_MS;
};
const RANGE_MESSAGE = "createdBefore must be after createdAfter, within 92 days";

export const etsyListOrdersInputSchema = obj({
  ...range, status: z.enum(["any", "unshipped", "shipped", "canceled"]).optional(), limit,
}).refine(inRange, RANGE_MESSAGE);
export const etsyGetOrderInputSchema = obj({ orderId: z.string().regex(/^[1-9][0-9]{0,19}$/) });
export const klaviyoListCampaignsInputSchema = obj({ ...range, limit }).refine(inRange, RANGE_MESSAGE);
/** Klaviyo pages lists by ten at most. */
export const klaviyoListListsInputSchema = obj({ limit: intRange(1, 10).optional() });
export const klaviyoListMetricsInputSchema = obj({ limit });
export const shippoListShipmentsInputSchema = obj({
  ...range, trackingStatus: z.enum(["unknown", "pre_transit", "transit", "delivered", "returned", "failure"]).optional(), limit,
}).refine(inRange, RANGE_MESSAGE);
export const shippoTrackShipmentInputSchema = obj({
  carrier: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), trackingNumber: z.string().regex(/^[A-Za-z0-9]{4,60}$/),
});
export const faireListOrdersInputSchema = obj({ createdAfter: instantSchema.optional(), limit });
export const faireGetOrderInputSchema = obj({ orderId: z.string().regex(/^bo_[a-z0-9]{1,40}$/) });

const tool = (name: string, inputSchema: z.ZodType, description: string) => Object.freeze({ name, inputSchema, description });
export const OAUTH_TOOLKIT_INFO = Object.freeze([
  Object.freeze({
    toolkit: ETSY_TOOLKIT, displayName: "Etsy", providerScopes: Object.freeze(["shops_r", "transactions_r"]),
    tools: Object.freeze([
      tool("etsy_list_orders", etsyListOrdersInputSchema,
        "List up to 50 orders from the connected Etsy shop, newest first, within a date range of at most 92 days. Read only."),
      tool("etsy_get_order", etsyGetOrderInputSchema, "Read one order from the connected Etsy shop by its order number. Read only."),
    ]),
  }),
  Object.freeze({
    toolkit: KLAVIYO_TOOLKIT, displayName: "Klaviyo",
    providerScopes: Object.freeze(["accounts:read", "campaigns:read", "lists:read", "metrics:read"]),
    tools: Object.freeze([
      tool("klaviyo_list_campaigns", klaviyoListCampaignsInputSchema,
        "List up to 50 campaigns from the connected Klaviyo account, newest first, within a date range of at most 92 days. Read only."),
      tool("klaviyo_list_lists", klaviyoListListsInputSchema, "List up to 10 lists from the connected Klaviyo account, newest first. Read only."),
      tool("klaviyo_list_metrics", klaviyoListMetricsInputSchema, "List up to 50 metrics the connected Klaviyo account records. Read only."),
    ]),
  }),
  Object.freeze({
    toolkit: SHIPPO_TOOLKIT, displayName: "Shippo", providerScopes: Object.freeze(["*"]),
    tools: Object.freeze([
      tool("shippo_list_shipments", shippoListShipmentsInputSchema,
        "List up to 50 purchased labels and their tracking from the connected Shippo account, within a date range of at most 92 days. Read only."),
      tool("shippo_track_shipment", shippoTrackShipmentInputSchema,
        "Read the tracking of one shipment by its carrier (for example usps) and tracking number. Read only."),
    ]),
  }),
  Object.freeze({
    toolkit: FAIRE_TOOLKIT, displayName: "Faire", providerScopes: Object.freeze(["READ_BRAND", "READ_ORDERS", "READ_SHIPMENTS", "READ_RETAILER"]),
    tools: Object.freeze([
      tool("faire_list_orders", faireListOrdersInputSchema,
        "List up to 50 wholesale orders of the connected Faire brand created since createdAfter (by default the last 30 days). "
        + "more: true means newer orders were left out; ask again with a later createdAfter. Read only."),
      tool("faire_get_order", faireGetOrderInputSchema, "Read one wholesale order of the connected Faire brand by its order ID (bo_...). Read only."),
    ]),
  }),
]);

/** C-37: the account address each toolkit may carry. Etsy names the shop; the others have one address. */
const DOMAINS: Readonly<Record<OauthToolkit, RegExp>> = {
  etsy: /^[a-z0-9][a-z0-9-]{0,59}\.etsy\.com$/, klaviyo: /^klaviyo\.com$/, shippo: /^goshippo\.com$/, faire: /^faire\.com$/,
};
export const isOauthAccountDomain = (toolkit: OauthToolkit, domain: string): boolean => DOMAINS[toolkit].test(domain);

/** C-39, C-40: what an owner reads before connecting and before disconnecting. */
export const OAUTH_RETENTION_LINES: Readonly<Record<OauthToolkit, string>> = Object.freeze({
  etsy: "We read orders only. Disconnecting asks Etsy to end our access and deletes our key to your shop and any reply drafted from its orders.",
  klaviyo: "We read campaigns, lists and metrics only. Disconnecting asks Klaviyo to end our access and deletes our key to your account.",
  shippo: "Shippo has one permission for every app, so its screen also mentions buying labels. We only read shipments and tracking. "
    + "Disconnecting deletes our key; to end the app's access at Shippo, remove it in your Shippo settings.",
  faire: "We read your brand's wholesale orders and the public name of the shop behind one, nothing else. Disconnecting asks Faire to end our access "
    + "and deletes our key to your brand, any reply drafted from its orders and any link between a customer and a shop.",
});
