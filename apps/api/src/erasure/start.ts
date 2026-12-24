// Builds the deletion worker (data-retention.md DR-11, DR-15, DR-17): the service pool erases, the runtime pool writes the receipt under RLS, and a
// business also has files in the site store and users of the sign-in service. In the time that is left it empties what has got too old.
import { createErasureWorker, createRetentionWorker, type ErasureRunSummary, type RetentionSummary } from "@zs/core";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { createPostgresRateLimiter } from "../public/postgres-limiter.js";
import { createR2SiteStore } from "../sites/r2-s3.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import type { ErasureEnv } from "./config.js";

/** Each look reads the whole list of users, and one that fails is an alert. */
export const SIGN_UP_SWEEP = { key: "erasure:sign-ups", rule: { limit: 1, windowMs: 6 * 3_600_000 } } as const;
/** `retentionErrors` apart from `errors`: neither hides the other from the alert (cron-outcome.ts). */
export type ErasureCronSummary = ErasureRunSummary & Omit<RetentionSummary, "errors"> & { readonly retentionErrors: number };

export const startErasure = (env: ErasureEnv, deps: { readonly clock: { now(): Date }; readonly generateId: () => string; readonly fetch?: typeof fetch }) =>
  withDualPools(env, { runtimeApp: "zs-erasure", serviceApp: "zs-erasure-service", label: "Deletion", runtimeMax: 1 },
    ({ servicePool, db }): { runner: { run(): Promise<ErasureCronSummary> } } => {
      // A call that hangs must leave time for the answer: Vercel stops the function at 30 s.
      const send = deps.fetch ?? fetch, auth = createSupabaseAuthAdmin({ projectRef: env.projectRef, serviceKey: env.serviceKey, fetch: send, timeoutMs: 5_000 });
      const service = serviceOf(servicePool), limiter = createPostgresRateLimiter(db, deps.clock);
      const deletions = createErasureWorker({
        service, db, clock: deps.clock, generateId: deps.generateId, budgetMs: env.budgetMs,
        business: {
          files: createR2SiteStore(env.r2, { fetch: send, clock: deps.clock }),
          users: { tenantOf: (id) => auth.readTenantClaim(id), remove: (id) => auth.deleteUser(id) },
        },
        report: (event) => console.error("Deletion step failed", event),
      });
      const retention = createRetentionWorker({
        service, clock: deps.clock, days: env.days, report: (event) => console.error("Retention step failed", event),
        signUps: {
          due: async () => (await limiter.take([SIGN_UP_SWEEP])).ok,
          unused: (before, inTime) => auth.unusedSignUps(before, inTime), remove: (id, before) => auth.deleteUnusedSignUp(id, before),
        },
      });
      return { runner: { async run() {
        const started = deps.clock.now().getTime(), done = await deletions.run();
        // What an owner asked for goes first. What only got old can wait for the next call.
        const { errors: retentionErrors, ...old } = await retention.run(env.budgetMs - (deps.clock.now().getTime() - started));
        return { ...done, ...old, retentionErrors };
      } } };
    });
