// Approval alerts env (approvals.md A-19, A-21). Never reads process.env.
import { z } from "zod";
import { publicPushKey, type PushKeys } from "@zs/core";
import { webPushPublicKeySchema } from "@zs/contracts";
import { int, switchSchema } from "../env-schema.js";
import { assertPinnedTls, caCertSchema, parseCronSwitch, type CronEnv } from "../delivery/worker-kit.js";

/** One push service gets this long. A run starts nothing that it could not wait for inside its budget, so the least one leaves time to find the work. */
export const PUSH_TIMEOUT_MS = 5_000;
const onSchema = z.object({
  APPROVAL_ALERTS_DATABASE_URL: z.string().min(1),
  APPROVAL_ALERTS_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  APPROVAL_ALERTS_RUN_BUDGET_MS: int(10_000, 20_000).default(15_000),
  WEB_PUSH_PUBLIC_KEY: webPushPublicKeySchema.optional(),
  WEB_PUSH_PRIVATE_KEY: z.string().min(1).optional(),
  WEB_PUSH_CONTACT: z.string().max(200).regex(/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, "Expected mailto:<address> or an https address").optional(),
  APP_ALERTS: switchSchema,
  EXPO_PUSH_ACCESS_TOKEN: z.string().regex(/^[\x21-\x7e]{10,500}$/).optional(),
});
export interface ApprovalAlertsEnv {
  readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly budgetMs: number;
  /** Browsers. Null when the server has no keys for them. */
  readonly keys: PushKeys | null;
  /** The owner app, through Expo's push service. Null while it is off. */
  readonly app: { readonly accessToken?: string } | null;
}
export const parseApprovalAlertsEnv = (env: Readonly<Record<string, string | undefined>>): CronEnv<ApprovalAlertsEnv> =>
  parseCronSwitch(env, "APPROVAL_ALERTS_WORKER", onSchema, (d) => {
    for (const name of ["APPROVAL_ALERTS_DATABASE_URL", "APPROVAL_ALERTS_SERVICE_DATABASE_URL"] as const) assertPinnedTls(name, d[name], d.DATABASE_CA_CERT);
    const names = ["WEB_PUSH_PUBLIC_KEY", "WEB_PUSH_PRIVATE_KEY", "WEB_PUSH_CONTACT"] as const, missing = names.filter((name) => d[name] === undefined);
    if (missing.length === names.length ? d.APP_ALERTS === "off" : missing.length > 0)
      throw new Error(`Invalid environment: ${missing.join(", ")} missing. Browsers need all of ${names.join(", ")}; without any, APP_ALERTS must be on`);
    const { WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey, WEB_PUSH_CONTACT: contact } = d;
    // A phone subscribed with the public half, so another private key would only earn refusals.
    if (privateKey !== undefined && publicPushKey(privateKey) !== publicKey)
      throw new Error("Invalid environment: WEB_PUSH_PRIVATE_KEY is not the private half of WEB_PUSH_PUBLIC_KEY");
    return {
      runtimeDatabaseUrl: d.APPROVAL_ALERTS_DATABASE_URL, serviceDatabaseUrl: d.APPROVAL_ALERTS_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, budgetMs: d.APPROVAL_ALERTS_RUN_BUDGET_MS,
      keys: publicKey !== undefined && privateKey !== undefined && contact !== undefined ? { publicKey, privateKey, contact } : null,
      app: d.APP_ALERTS === "off" ? null : d.EXPO_PUSH_ACCESS_TOKEN === undefined ? {} : { accessToken: d.EXPO_PUSH_ACCESS_TOKEN },
    };
  });
