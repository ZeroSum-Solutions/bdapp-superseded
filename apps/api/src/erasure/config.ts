// Deletion worker env (data-retention.md DR-11, DR-17, DR-20). Never reads process.env.
import { RETENTION_DAYS } from "@zs/core";
import { z } from "zod";
import { assertPinnedTls, caCertSchema, parseCronSwitch, r2Fields, r2From, type CronEnv } from "../delivery/worker-kit.js";
import { int } from "../env-schema.js";
import type { R2SiteStoreConfig } from "../sites/r2-s3.js";
import { assertServiceKey } from "../supabase-auth-admin.js";

const onSchema = z.object({
  ERASURE_DATABASE_URL: z.string().min(1),
  ERASURE_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  // A business has files and users too (DR-15). Asked for from the start: the first deletion that is due may be one.
  ...r2Fields,
  ZS_TARGET_REF: z.string().regex(/^[a-z]{20}$/, "must be the Supabase project ref"),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  // No step starts after this. Each is one transaction, and Vercel stops the function at 30 s.
  ERASURE_RUN_BUDGET_MS: int(1_000, 15_000).default(10_000),
  // DR-17: how old a request copy, and the user of a sign-up that nobody finished, may get. A link that was asked for again counts from then.
  ERASURE_COPY_DAYS: int(30, 3_650).default(RETENTION_DAYS.copies),
  ERASURE_SIGN_UP_DAYS: int(7, 3_650).default(RETENTION_DAYS.signUps),
});
export interface ErasureEnv {
  readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined; readonly budgetMs: number;
  readonly r2: R2SiteStoreConfig; readonly projectRef: string; readonly serviceKey: string;
  readonly days: { readonly copies: number; readonly signUps: number };
}
export const parseErasureEnv = (env: Readonly<Record<string, string | undefined>>): CronEnv<ErasureEnv> =>
  parseCronSwitch(env, "ERASURE_WORKER", onSchema, (d) => {
    for (const name of ["ERASURE_DATABASE_URL", "ERASURE_SERVICE_DATABASE_URL"] as const) assertPinnedTls(name, d[name], d.DATABASE_CA_CERT);
    let serviceKey: string;
    try { serviceKey = assertServiceKey(d.SUPABASE_SERVICE_ROLE_KEY, d.ZS_TARGET_REF); }
    catch { throw new Error("Invalid environment: SUPABASE_SERVICE_ROLE_KEY is not the service_role key of ZS_TARGET_REF"); }
    return {
      runtimeDatabaseUrl: d.ERASURE_DATABASE_URL, serviceDatabaseUrl: d.ERASURE_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, budgetMs: d.ERASURE_RUN_BUDGET_MS,
      r2: r2From(d), projectRef: d.ZS_TARGET_REF, serviceKey, days: { copies: d.ERASURE_COPY_DAYS, signUps: d.ERASURE_SIGN_UP_DAYS },
    };
  });
