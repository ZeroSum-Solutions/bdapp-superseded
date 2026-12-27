// Builds the connections worker (and optional native Shopify worker) with its service pool (C-3, C-7, C-14, C-24).
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  createCodeMailer, createComposioClient, createConnectionsWorker, createOauthWorker, createOrderCodes, createShopifyClient, createShopifyNativeWorker,
  type ConnectionsWorker, type ConnectionsWorkerReport, type ShopifyNativeReport, type ShopifyNativeWorker,
} from "@zs/core";
import type { Pool } from "pg";
import { serviceOf, withSinglePool } from "../delivery/worker-kit.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import type { ConnectionsWorkerRuntimeEnv } from "./config.js";
import { createShopifyHub } from "./shopify-hub.js";

const NOTEWORTHY = new Set<ConnectionsWorkerReport["kind"]>([
  "reauthorize", "disconnect_retry", "sweep_failed", "health_failed", "pass_stopped",
  "oauth_call_failed", "oauth_unsealable", "oauth_not_configured", "cooldown", "account_mismatch", "link_orphan", "key_refused", "link_refused", "database_error",
  "order_code_mail",
]);
const NATIVE_NOTEWORTHY = new Set<ShopifyNativeReport["kind"]>(["needs_reauth", "non_expiring_refused", "hub_failed", "claim_locked", "order_data_request", "order_list_unreadable"]);
type Logger = { info(m: string, e: unknown): void; warn(m: string, e: unknown): void };

export const connectionsWorkerReporter = (log: Logger) => (event: ConnectionsWorkerReport): void => {
  if (event.kind === "run")
    log.info("Connections run", { tenantId: event.tenantId, connectionId: event.connectionId,
      tool: event.tool, code: event.code, ms: event.ms });
  else if (event.kind === "order_lookup" || event.kind === "order_buyer") log[event.code === "failed" ? "warn" : "info"]("Connections order lookup", event);
  else if (NOTEWORTHY.has(event.kind)) log.warn("Connections worker", event);
};
export const shopifyNativeReporter = (log: Logger) => (event: ShopifyNativeReport): void => {
  if (NATIVE_NOTEWORTHY.has(event.kind) || (event.kind === "order_lookup" && event.code === "failed")) log.warn("Shopify native", event);
  else log.info("Shopify native", event);
};

export const startConnectionsWorker = (
  env: ConnectionsWorkerRuntimeEnv,
  deps: { readonly clock: { now(): Date }; readonly fetch?: typeof fetch },
): { worker: ConnectionsWorker; pool: Pool; native: ShopifyNativeWorker | null } =>
  withSinglePool(env, "zs-connections", "Connections", (pool) => {
    const service = serviceOf(pool);
    const fetchOpt = deps.fetch ? { fetch: deps.fetch } : {};
    const s = env.shopify, report = connectionsWorkerReporter(console);
    const codes = env.orderCodes === null ? {} : { orderCodes: createOrderCodes({
      service, clock: deps.clock, key: env.orderCodes.key, report, mail: createCodeMailer({ config: env.orderCodes.resend, ...fetchOpt }) }) };
    const native = s === null ? null : createShopifyNativeWorker({
      service, newId: randomUUID, clock: deps.clock,
      client: createShopifyClient({ clientId: s.clientId, clientSecret: s.secrets.current, apiVersion: s.apiVersion, ...fetchOpt }),
      config: { clientId: s.clientId, secrets: s.secrets, sealKeys: s.sealKeys, graceDays: s.graceDays, orderReplies: s.orderReplies },
      hub: createShopifyHub({
        pool, clock: deps.clock, signInUrl: s.signInUrl,
        auth: createSupabaseAuthAdmin({ projectRef: s.projectRef, serviceKey: s.serviceKey, ...fetchOpt }),
        report: (event) => console.warn("Shopify hub", event),
      }),
      report: shopifyNativeReporter(console), ...codes,
    });
    // Also without its settings: connections and attempts that are left still have to end (C-39).
    const oauth = createOauthWorker({
      service, newId: randomUUID, clock: deps.clock, sleep: (ms) => setTimeout(ms), ...fetchOpt, report,
      config: { clients: env.oauth?.clients ?? {}, sealKeys: env.oauth?.sealKeys ?? null, callbackUrl: env.callbackUrl, buyerLinks: env.orderReplies && env.orderReplyLinks },
    });
    const worker = createConnectionsWorker({
      service, clock: deps.clock,
      composio: createComposioClient({ apiKey: env.composioApiKey, ...fetchOpt }),
      config: { env: env.env, callbackUrl: env.callbackUrl, authConfigIds: { ...env.authConfigIds } },
      ...(native === null ? {} : {
        native: { run: native.run, finishDisconnect: native.finishDisconnect, pass: native.pass },
      }),
      oauth, orderReplies: env.orderReplies, orderReplyLinks: env.orderReplyLinks, ...codes,
      report,
    });
    return { worker, native };
  }, 4);
