// Connections worker env (connections.md C-2, C-3, C-7, C-9, C-21..C-24, C-32, C-42, C-43, C-46). Never reads process.env.
import { OAUTH_TOOLKITS, type OauthToolkit } from "@zs/contracts";
import { parseResendEnv, parseSealKeys, type OauthClient, type ResendConfig, type ShopifySealKeys } from "@zs/core";
import { z } from "zod";
import { formatIssues, optPair, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { assertPinnedTls, caCertSchema, nonEmpty, parseCronSecret, pickNonEmpty } from "../delivery/worker-kit.js";
import { switchSchema } from "../env-schema.js";
import { assertServiceKey } from "../supabase-auth-admin.js";

const REQ = "is required when any CONNECTIONS_ variable is set", SREQ = "is required when any SHOPIFY_ variable is set";
const OREQ = "is required when an Etsy, Klaviyo, Shippo or Faire app is set";
const sealKey = (n: string, error = SREQ) => z.string({ error }).regex(/^[A-Za-z0-9+/]{43}=$/, `${n} must be 32 bytes of base64`);
const keyId = (error?: string) =>
  z.string(error ? { error } : undefined).regex(/^[A-Za-z0-9_-]{1,32}$/, "must be 1 to 32 letters, digits, - or _");

const schema = z.object({
  COMPOSIO_API_KEY: z.string({ error: REQ }).min(1, REQ).max(512),
  CONNECTIONS_ENV: z.enum(["production", "preview"], { error: "must be production or preview" }),
  CONNECTIONS_INTERNAL_SECRET: signingSecretVariable(REQ), CONNECTIONS_INTERNAL_PREVIOUS_SECRET: signingSecretVariable(REQ).optional(),
  CONNECTIONS_DATABASE_URL: z.string({ error: REQ }).min(1, REQ), DATABASE_CA_CERT: caCertSchema,
  CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID: z.string({ error: REQ }).regex(/^[A-Za-z0-9_-]{1,128}$/, "must be a Composio auth config ID"),
  CONNECTIONS_CALLBACK_URL: secureUrlVariable("CONNECTIONS_CALLBACK_URL", REQ), ORDER_REPLIES: switchSchema,
  ORDER_REPLY_LINKS: switchSchema, ORDER_REPLY_CODES: switchSchema,
});
const CREQ = "is required when ORDER_REPLIES and ORDER_REPLY_CODES are on";
/** C-46. A new key ends the codes that are out, so it has no previous one. */
const codesSchema = z.object({
  ORDER_CODE_KEY: sealKey("ORDER_CODE_KEY", CREQ), RESEND_API_KEY: z.string({ error: CREQ }), RESEND_FROM: z.string({ error: CREQ }),
  RESEND_BASE_URL: z.string().optional(),
});
export interface OrderCodesRuntimeEnv { readonly key: Uint8Array; readonly resend: ResendConfig }
function parseOrderCodesEnv(vars: Readonly<Record<string, string | undefined>>): OrderCodesRuntimeEnv {
  const parsed = codesSchema.safeParse(pickNonEmpty(vars, Object.keys(codesSchema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const { ORDER_CODE_KEY, ...resend } = parsed.data;
  return { key: Buffer.from(ORDER_CODE_KEY, "base64"), resend: parseResendEnv(resend) };
}
const nativeSchema = z.object({
  SHOPIFY_CLIENT_ID: z.string({ error: SREQ }).regex(/^[a-f0-9]{32}$/, "must be the app's client ID (32 hex characters)"),
  SHOPIFY_CLIENT_SECRET: z.string({ error: SREQ }).min(16).max(256), SHOPIFY_CLIENT_SECRET_PREVIOUS: z.string().min(16).max(256).optional(),
  SHOPIFY_TOKEN_SEAL_KEY: sealKey("SHOPIFY_TOKEN_SEAL_KEY"), SHOPIFY_TOKEN_SEAL_KEY_ID: keyId(SREQ),
  SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS: sealKey("SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS").optional(),
  SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID: keyId().optional(),
  SHOPIFY_API_VERSION: z.string()
    .regex(/^20[0-9]{2}-(01|04|07|10)$/, "must be a quarterly Admin API version such as 2026-10").default("2026-10"),
  SHOPIFY_PLAN_GRACE_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  ORDER_REPLIES: switchSchema,
  ZS_TARGET_REF: z.string({ error: SREQ }).regex(/^[a-z]{20}$/, "must be the Supabase project ref"),
  SUPABASE_SERVICE_ROLE_KEY: z.string({ error: SREQ }).min(1), HUB_SIGN_IN_URL: secureUrlVariable("HUB_SIGN_IN_URL", SREQ),
});
const clientPart = z.string().regex(/^[\x21-\x7e]{8,256}$/, "must be 8 to 256 characters with no spaces").optional();
/** C-42: one token key for the tier and one client pair per provider. */
const oauthSchema = z.object({
  CONNECTIONS_TOKEN_KEY: sealKey("CONNECTIONS_TOKEN_KEY", OREQ), CONNECTIONS_TOKEN_KEY_ID: keyId(OREQ),
  CONNECTIONS_TOKEN_KEY_PREVIOUS: sealKey("CONNECTIONS_TOKEN_KEY_PREVIOUS").optional(), CONNECTIONS_TOKEN_KEY_PREVIOUS_ID: keyId().optional(),
  ETSY_CLIENT_ID: clientPart, ETSY_CLIENT_SECRET: clientPart, KLAVIYO_CLIENT_ID: clientPart, KLAVIYO_CLIENT_SECRET: clientPart,
  SHIPPO_CLIENT_ID: clientPart, SHIPPO_CLIENT_SECRET: clientPart, FAIRE_CLIENT_ID: clientPart, FAIRE_CLIENT_SECRET: clientPart,
});
export const OAUTH_WORKER_VARIABLES: readonly string[] = Object.freeze(Object.keys(oauthSchema.shape));
const NATIVE_SWITCHES = [
  "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_CLIENT_SECRET_PREVIOUS", "SHOPIFY_TOKEN_SEAL_KEY",
  "SHOPIFY_TOKEN_SEAL_KEY_ID", "SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS", "SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID",
  "SHOPIFY_API_VERSION", "SHOPIFY_PLAN_GRACE_DAYS",
] as const;
const SWITCHES = [
  "CONNECTIONS_ENV", "CONNECTIONS_INTERNAL_SECRET", "CONNECTIONS_INTERNAL_PREVIOUS_SECRET",
  "CONNECTIONS_DATABASE_URL", "CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID", "CONNECTIONS_CALLBACK_URL",
] as const;

interface ShopifyNativeRuntimeEnv {
  readonly clientId: string; readonly secrets: { readonly current: string; readonly previous?: string };
  readonly sealKeys: ShopifySealKeys; readonly apiVersion: string; readonly graceDays: number;
  readonly orderReplies: boolean;
  readonly projectRef: string; readonly serviceKey: string; readonly signInUrl: string;
}
export interface OauthRuntimeEnv {
  readonly clients: Partial<Readonly<Record<OauthToolkit, OauthClient>>>; readonly sealKeys: ShopifySealKeys;
}
export interface ConnectionsWorkerRuntimeEnv {
  readonly env: "production" | "preview"; readonly composioApiKey: string;
  readonly internalSecrets: { readonly current: string; readonly previous?: string };
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly authConfigIds: Readonly<Record<string, string>>; readonly callbackUrl: string;
  readonly shopify: ShopifyNativeRuntimeEnv | null; readonly oauth: OauthRuntimeEnv | null;
  /** C-43: the switch of C-32, for the `oauth` tier. */ readonly orderReplies: boolean;
  /** C-44: the second one, for Faire. */ readonly orderReplyLinks: boolean;
  /** C-46: null when codes are off. */ readonly orderCodes: OrderCodesRuntimeEnv | null;
}
interface ConnectionsEnv { readonly worker: ConnectionsWorkerRuntimeEnv | null; readonly cronSecret: string | null }

export function parseShopifyNativeEnv(vars: Readonly<Record<string, string | undefined>>): ShopifyNativeRuntimeEnv | null {
  if (!NATIVE_SWITCHES.some((n) => nonEmpty(vars, n))) return null;
  const parsed = nativeSchema.safeParse(pickNonEmpty(vars, Object.keys(nativeSchema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  if ((d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS === undefined) !== (d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID === undefined))
    throw new Error("Invalid environment: SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS and SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID are set together");
  if (d.SHOPIFY_CLIENT_SECRET_PREVIOUS !== undefined && d.SHOPIFY_CLIENT_SECRET_PREVIOUS === d.SHOPIFY_CLIENT_SECRET)
    throw new Error("Invalid environment: SHOPIFY_CLIENT_SECRET_PREVIOUS must differ from SHOPIFY_CLIENT_SECRET");
  let sealKeys: ShopifySealKeys, serviceKey: string;
  try {
    sealKeys = parseSealKeys({
      current: d.SHOPIFY_TOKEN_SEAL_KEY, currentId: d.SHOPIFY_TOKEN_SEAL_KEY_ID,
      ...(d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS === undefined ? {} : {
        previous: d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS, previousId: d.SHOPIFY_TOKEN_SEAL_KEY_PREVIOUS_ID!,
      }),
    });
  } catch (e) { throw new Error(`Invalid environment: ${e instanceof Error ? e.message : "the seal keys are invalid"}`); }
  try { serviceKey = assertServiceKey(d.SUPABASE_SERVICE_ROLE_KEY, d.ZS_TARGET_REF); }
  catch { throw new Error("Invalid environment: SUPABASE_SERVICE_ROLE_KEY is not the service_role key of ZS_TARGET_REF"); }
  return {
    clientId: d.SHOPIFY_CLIENT_ID, secrets: optPair(d.SHOPIFY_CLIENT_SECRET, d.SHOPIFY_CLIENT_SECRET_PREVIOUS),
    sealKeys, apiVersion: d.SHOPIFY_API_VERSION, graceDays: d.SHOPIFY_PLAN_GRACE_DAYS, orderReplies: d.ORDER_REPLIES === "on",
    projectRef: d.ZS_TARGET_REF, serviceKey, signInUrl: d.HUB_SIGN_IN_URL,
  };
}

type OauthVariable = keyof z.infer<typeof oauthSchema>;
/** C-42. A token key alone is allowed: connections that are left can still be opened and ended with it. */
export function parseOauthEnv(vars: Readonly<Record<string, string | undefined>>): OauthRuntimeEnv | null {
  if (!OAUTH_WORKER_VARIABLES.some((n) => nonEmpty(vars, n))) return null;
  const parsed = oauthSchema.safeParse(pickNonEmpty(vars, OAUTH_WORKER_VARIABLES));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data, clients: Partial<Record<OauthToolkit, OauthClient>> = {};
  for (const toolkit of OAUTH_TOOLKITS) {
    const name = toolkit.toUpperCase(), id = d[`${name}_CLIENT_ID` as OauthVariable], secret = d[`${name}_CLIENT_SECRET` as OauthVariable];
    if ((id === undefined) !== (secret === undefined))
      throw new Error(`Invalid environment: ${name}_CLIENT_ID and ${name}_CLIENT_SECRET are set together`);
    if (id !== undefined && secret !== undefined) clients[toolkit] = { id, secret };
  }
  if ((d.CONNECTIONS_TOKEN_KEY_PREVIOUS === undefined) !== (d.CONNECTIONS_TOKEN_KEY_PREVIOUS_ID === undefined))
    throw new Error("Invalid environment: CONNECTIONS_TOKEN_KEY_PREVIOUS and CONNECTIONS_TOKEN_KEY_PREVIOUS_ID are set together");
  try {
    return { clients, sealKeys: parseSealKeys({
      current: d.CONNECTIONS_TOKEN_KEY, currentId: d.CONNECTIONS_TOKEN_KEY_ID,
      ...(d.CONNECTIONS_TOKEN_KEY_PREVIOUS === undefined ? {} : {
        previous: d.CONNECTIONS_TOKEN_KEY_PREVIOUS, previousId: d.CONNECTIONS_TOKEN_KEY_PREVIOUS_ID!,
      }),
    }) };
  } catch (e) { throw new Error(`Invalid environment: ${e instanceof Error ? e.message : "the token keys are invalid"}`); }
}

export function parseConnectionsEnv(env: Readonly<Record<string, string | undefined>>): ConnectionsEnv {
  if (!SWITCHES.some((n) => nonEmpty(env, n))) {
    if (NATIVE_SWITCHES.some((n) => nonEmpty(env, n)))
      throw new Error("Invalid environment: the SHOPIFY_ variables need the CONNECTIONS_ variables too");
    if (OAUTH_WORKER_VARIABLES.some((n) => nonEmpty(env, n)))
      throw new Error("Invalid environment: the Etsy, Klaviyo, Shippo and Faire apps need the CONNECTIONS_ variables too");
    return { worker: null, cronSecret: null };
  }
  const cronSecret = parseCronSecret(env.CRON_SECRET);
  const parsed = schema.safeParse(pickNonEmpty(env, Object.keys(schema.shape)));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const d = parsed.data;
  assertPinnedTls("CONNECTIONS_DATABASE_URL", d.CONNECTIONS_DATABASE_URL, d.DATABASE_CA_CERT);
  if (d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET !== undefined
    && d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET === d.CONNECTIONS_INTERNAL_SECRET)
    throw new Error("Invalid environment: CONNECTIONS_INTERNAL_PREVIOUS_SECRET must differ from CONNECTIONS_INTERNAL_SECRET");
  return {
    cronSecret,
    worker: {
      env: d.CONNECTIONS_ENV, composioApiKey: d.COMPOSIO_API_KEY,
      internalSecrets: optPair(d.CONNECTIONS_INTERNAL_SECRET, d.CONNECTIONS_INTERNAL_PREVIOUS_SECRET),
      serviceDatabaseUrl: d.CONNECTIONS_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
      authConfigIds: { shopify: d.CONNECTIONS_SHOPIFY_AUTH_CONFIG_ID }, callbackUrl: d.CONNECTIONS_CALLBACK_URL,
      shopify: parseShopifyNativeEnv(env), oauth: parseOauthEnv(env), orderReplies: d.ORDER_REPLIES === "on",
      orderReplyLinks: d.ORDER_REPLY_LINKS === "on",
      orderCodes: d.ORDER_REPLIES === "on" && d.ORDER_REPLY_CODES === "on" ? parseOrderCodesEnv(env) : null,
    },
  };
}
