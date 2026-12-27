import { z } from "zod";
import {
  b64url43Schema, cmdSchema, emptyObjectSchema, httpsUrl, idSchema, instantSchema, intRange, listResponseSchema,
  nonnegInt, obj, str,
} from "./primitives.js";
import { OAUTH_RETENTION_LINES, OAUTH_TOOLKIT_INFO, isOauthAccountDomain, isOauthToolkit, oauthToolkitSchema } from "./oauth-toolkits.js";

/** Connections of every tier (connections.md); no provider IDs leave core. */
export const CONNECTION_CONNECT_ACTION = "connection.connect";
export const CONNECTION_DISCONNECT_ACTION = "connection.disconnect";
export const CONNECTION_DISCONNECT_REQUESTED_EVENT = "connection.disconnect_requested";
export const CONNECTION_CONNECTED_EVENT = "connection.connected";
export const toolkitSchema = z.string().regex(/^[a-z0-9_-]{1,40}$/);
export const shopDomainSchema = z.string().max(200).trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/);
/** The account address a connection carries: a store's domain, or the one C-37 names for the toolkit. */
export const accountDomainSchema = z.string().max(253).regex(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/);
export const isAccountDomain = (toolkit: string, domain: string): boolean =>
  isOauthToolkit(toolkit) ? isOauthAccountDomain(toolkit, domain) : shopDomainSchema.safeParse(domain).success;
export const accountLabelSchema = z.string().max(480)
  .refine((v) => [...v].length >= 1 && [...v].length <= 120, "A label is 1 to 120 characters");
export const CONNECT_ATTEMPT_HEADER = "x-zs-connect-attempt";
export const CONNECT_GRANT_HEADER = "x-zs-connect-grant";
export const CONNECT_ATTEMPT_PATTERN = /^zca1\.[A-Za-z0-9_-]{1,2400}\.[A-Za-z0-9_-]{43}$/;
export const CONNECT_GRANT_PATTERN = /^zcg1\.[A-Za-z0-9_-]{1,2800}\.[A-Za-z0-9_-]{43}$/;
export const CONNECT_ERROR_REASONS = Object.freeze([
  "invalid_attempt", "browser_mismatch", "attempt_changed", "forbidden", "rate_limited",
  "conflict", "not_connected", "expired", "provider_unavailable",
] as const);
export const connectErrorReasonSchema = z.enum(CONNECT_ERROR_REASONS);
export type ConnectErrorReason = z.infer<typeof connectErrorReasonSchema>;

// C-4, C-36: Shopify names its store; an oauth toolkit names none (core checks which).
export const connectConnectionRequestSchema = obj({ shopDomain: shopDomainSchema.optional(), browserBinding: b64url43Schema });
export const connectConnectionResponseSchema = obj({ authorizeUrl: httpsUrl() });
export const pendingConnectionSchema = obj({
  grantId: b64url43Schema, toolkit: toolkitSchema, shopDomain: accountDomainSchema,
  accountLabel: accountLabelSchema, expiresAt: instantSchema, tokensWithAccess: nonnegInt,
}).refine((p) => isAccountDomain(p.toolkit, p.shopDomain), { path: ["shopDomain"], message: "Not an address of this service" });
export type PendingConnection = z.infer<typeof pendingConnectionSchema>;
export const confirmConnectionRequestSchema = obj({ grantId: b64url43Schema });

/** C-14: strip controls/format chars before NFC so normalization is idempotent; 1..120 code points. */
export function normalizeAccountLabel(raw: string): string | null {
  const label = raw
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/[\p{Cf}\p{Cs}\p{Co}\p{Cn}]/gu, "")
    .normalize("NFC").replace(/\s+/gu, " ").trim();
  const cut = [...label].slice(0, 120).join("").trim().normalize("NFC");
  return cut.length > 0 ? cut : null;
}

export const connectConnectionInputSchema = obj({
  connectionId: idSchema, toolkit: toolkitSchema, externalAccountId: str(1, 64),
  accountDomain: accountDomainSchema, accountLabel: accountLabelSchema,
});
export const connectConnectionCommandSchema = cmdSchema(CONNECTION_CONNECT_ACTION, "connection", connectConnectionInputSchema);
export const disconnectConnectionInputSchema = obj({ connectionId: idSchema });
export const disconnectConnectionCommandSchema = cmdSchema(CONNECTION_DISCONNECT_ACTION, "connection", disconnectConnectionInputSchema);
export const connectionStatusSchema = z.enum(["active", "reauthorize", "disconnecting", "disconnected"]);
export const connectionReauthorizeReasonSchema = z.enum(["provider_status", "auth_error"]);
export const connectionTierSchema = z.enum(["native", "composio", "oauth"]);
export type ConnectionTier = z.infer<typeof connectionTierSchema>;
export const connectionSchema = obj({
  id: idSchema, toolkit: toolkitSchema, accountLabel: z.string().nullable(), accountDomain: z.string(),
  status: connectionStatusSchema, reauthorizeReason: connectionReauthorizeReasonSchema.nullable(),
  revokeFailed: z.boolean(), readBlocked: z.boolean().default(false), tier: connectionTierSchema.optional(),
  lastCheckedAt: instantSchema, createdAt: instantSchema,
});
export type Connection = z.infer<typeof connectionSchema>;
export const connectionListSchema = listResponseSchema(connectionSchema);
export type ConnectionList = z.infer<typeof connectionListSchema>;

export const SHOPIFY_TOOLKIT = "shopify";
export const SHOPIFY_LIST_ORDERS_TOOL = "shopify_list_orders";
export const SHOPIFY_GET_ORDER_TOOL = "shopify_get_order";
export const SHOPIFY_MAX_RANGE_MS = 92 * 24 * 60 * 60 * 1000;
export const shopifyListOrdersInputSchema = obj({
  createdAfter: instantSchema.optional(), createdBefore: instantSchema.optional(),
  status: z.enum(["open", "closed", "cancelled", "any"]).optional(), limit: intRange(1, 50).optional(),
}).refine((v) => {
  if (!v.createdAfter || !v.createdBefore) return true;
  const span = Date.parse(v.createdBefore) - Date.parse(v.createdAfter);
  return span > 0 && span <= SHOPIFY_MAX_RANGE_MS;
}, "createdBefore must be after createdAfter, within 92 days");
export const shopifyGetOrderInputSchema = obj({ orderId: z.string().regex(/^[0-9]{1,20}$/) });
interface ConnectionToolInfo { readonly name: string; readonly description: string; readonly inputSchema: z.ZodType }
interface ConnectionToolkitInfo {
  readonly toolkit: string; readonly displayName: string;
  readonly providerScopes: readonly string[]; readonly tools: readonly ConnectionToolInfo[];
}
// C-17: auth config holds read_orders only; never list ungranted scopes.
export const CONNECTION_TOOLKITS: readonly ConnectionToolkitInfo[] = Object.freeze([Object.freeze({
  toolkit: SHOPIFY_TOOLKIT, displayName: "Shopify", providerScopes: Object.freeze(["read_orders"]),
  tools: Object.freeze([
    Object.freeze({ name: SHOPIFY_LIST_ORDERS_TOOL, inputSchema: shopifyListOrdersInputSchema,
      description: "List up to 50 orders from the connected Shopify store, newest first, "
        + "within a date range of at most 92 days. Read only." }),
    Object.freeze({ name: SHOPIFY_GET_ORDER_TOOL, inputSchema: shopifyGetOrderInputSchema,
      description: "Read one order from the connected Shopify store by its numeric ID. Read only." }),
  ]),
}), ...OAUTH_TOOLKIT_INFO]);
/** C-42: the oauth toolkits this environment offers. Shopify is not listed: it is always offered. */
export const offeredToolkitsSchema = obj({ toolkits: z.array(oauthToolkitSchema).max(16) });
export type OfferedToolkits = z.infer<typeof offeredToolkitsSchema>;
export const connectionToolkit = (toolkit: string) => CONNECTION_TOOLKITS.find((e) => e.toolkit === toolkit);
export const CONNECTION_RETENTION_LINE =
  "Composio, our connection provider, keeps a log of what the agent asks for and what comes back for up to one year. "
  + "Disconnecting stops our access and asks Shopify to remove the app's access.";
export const connectionRetentionLine = (toolkit: string): string =>
  isOauthToolkit(toolkit) ? OAUTH_RETENTION_LINES[toolkit] : CONNECTION_RETENTION_LINE;

export const CONNECTION_TOOL_ERROR_CODES = Object.freeze([
  "not_found", "invalid_arguments", "connection_needs_reconnect", "provider_rate_limited",
  "provider_unavailable", "provider_permission_denied",
] as const);
export const connectionToolErrorCodeSchema = z.enum(CONNECTION_TOOL_ERROR_CODES);
export type ConnectionToolErrorCode = z.infer<typeof connectionToolErrorCodeSchema>;
const retryAfter = intRange(1, 86_400).optional();
export const connectionToolErrorSchema = obj({ error: obj({ code: connectionToolErrorCodeSchema, retryAfterSeconds: retryAfter }) });
export const listConnectionsToolInputSchema = emptyObjectSchema;
export const listConnectionToolsInputSchema = obj({ connectionId: idSchema });
export const runConnectionToolInputSchema = obj({
  connectionId: idSchema, tool: str(1, 40), arguments: z.record(z.string(), z.unknown()).default({}),
});
export const CONNECTION_RESULT_MAX_BYTES = 64 * 1024;
export const connectionToolResultSchema = obj({ data: z.unknown(), truncated: z.boolean(), notice: z.string().min(1) });

// C-3: signed internal worker operations.
export const connectorLinkRequestSchema = obj({
  tenantId: idSchema, toolkit: toolkitSchema, attemptId: idSchema, connectionId: idSchema,
  shopDomain: shopDomainSchema.optional(), createdBy: idSchema, browserHash: b64url43Schema,
});
export const connectorLinkResponseSchema = obj({
  outcome: z.literal("linked"), redirectUrl: httpsUrl(),
  // C-36: both null on the oauth tier.
  composioAccountId: str(1, 128).nullable(), authConfigId: str(1, 128).nullable(), expiresAt: instantSchema,
}).or(obj({
  outcome: z.literal("refused"), code: z.enum(["provider_unavailable", "provider_rate_limited", "not_found"]),
  retryAfterSeconds: retryAfter,
}));
export type ConnectorLinkResponse = z.infer<typeof connectorLinkResponseSchema>;
/** C-36: what the provider sends back to the callback. No code: the owner declined, or the provider failed. */
export const connectorOauthSchema = obj({ code: str(1, 2048).nullable(), state: b64url43Schema });
export const connectorCompleteRequestSchema = obj({
  tenantId: idSchema, attemptId: idSchema, sessionUri: str(1, 2048).nullable(),
  // C-36: the oauth tier's callback values. The key is sent for that tier only.
  oauth: connectorOauthSchema.optional(),
});
export const connectorCompleteResponseSchema = z.discriminatedUnion("outcome", [
  obj({
    outcome: z.literal("verified"), composioAccountId: str(1, 128).nullable(), externalAccountId: str(1, 64),
    accountDomain: accountDomainSchema, accountLabel: accountLabelSchema,
  }),
  obj({ outcome: z.literal("pending") }),
  obj({ outcome: z.literal("refused"), reason: connectErrorReasonSchema }),
]);
export type ConnectorCompleteResponse = z.infer<typeof connectorCompleteResponseSchema>;
export const connectorCancelRequestSchema = obj({ tenantId: idSchema, attemptId: idSchema });
export const connectorCancelResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("cancelled"), revokeFailed: z.boolean() }),
  obj({ outcome: z.literal("not_found") }),
  obj({
    outcome: z.literal("refused"), code: z.enum(["account_mismatch", "provider_rate_limited", "in_progress"]),
    retryAfterSeconds: retryAfter,
  }),
]);
export const connectorRunRequestSchema = obj({
  tenantId: idSchema, connectionId: idSchema, tool: str(1, 40), arguments: z.record(z.string(), z.unknown()),
});
export const connectorRunResponseSchema = z.discriminatedUnion("outcome", [
  obj({ outcome: z.literal("ok"), data: z.unknown(), truncated: z.boolean() }),
  obj({ outcome: z.literal("error"), code: connectionToolErrorCodeSchema, retryAfterSeconds: retryAfter }),
]);
export type ConnectorRunResponse = z.infer<typeof connectorRunResponseSchema>;
export const connectorDisconnectRequestSchema = obj({ tenantId: idSchema, connectionId: idSchema });
export const connectorDisconnectResponseSchema = obj({ outcome: z.enum(["disconnected", "pending", "not_found"]) });
export const CONNECTOR_OPERATIONS = Object.freeze(["link", "complete", "cancel", "run", "disconnect", "order_lookup", "order_buyer", "order_code_send", "order_code_check"] as const);
export type ConnectorOperation = (typeof CONNECTOR_OPERATIONS)[number];
