// Deletion worker env (data-retention.md DR-11, DR-20). Never reads process.env.
import { z } from "zod";
import { assertPinnedTls, caCertSchema, parseCronSwitch, type CronEnv } from "../delivery/worker-kit.js";
import { int } from "../env-schema.js";

const onSchema = z.object({
  ERASURE_DATABASE_URL: z.string().min(1),
  ERASURE_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  // No step starts after this. Each is one transaction, and Vercel stops the function at 30 s.
  ERASURE_RUN_BUDGET_MS: int(1_000, 15_000).default(10_000),
});
export interface ErasureEnv {
  readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined; readonly budgetMs: number;
}
export const parseErasureEnv = (env: Readonly<Record<string, string | undefined>>): CronEnv<ErasureEnv> =>
  parseCronSwitch(env, "ERASURE_WORKER", onSchema, (d) => {
    for (const name of ["ERASURE_DATABASE_URL", "ERASURE_SERVICE_DATABASE_URL"] as const) assertPinnedTls(name, d[name], d.DATABASE_CA_CERT);
    return {
      runtimeDatabaseUrl: d.ERASURE_DATABASE_URL, serviceDatabaseUrl: d.ERASURE_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, budgetMs: d.ERASURE_RUN_BUDGET_MS,
    };
  });
