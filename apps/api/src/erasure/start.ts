// Builds the deletion worker (data-retention.md DR-11, DR-15): the service pool erases, the runtime pool writes the receipt under RLS, and a
// business also has files in the site store and users of the sign-in service.
import { createErasureWorker, type ErasureRunSummary } from "@zs/core";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { createR2SiteStore } from "../sites/r2-s3.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import type { ErasureEnv } from "./config.js";

export const startErasure = (env: ErasureEnv, deps: { readonly clock: { now(): Date }; readonly generateId: () => string; readonly fetch?: typeof fetch }) =>
  withDualPools(env, { runtimeApp: "zs-erasure", serviceApp: "zs-erasure-service", label: "Deletion", runtimeMax: 1 },
    ({ servicePool, db }): { runner: { run(): Promise<ErasureRunSummary> } } => {
      const send = deps.fetch ?? fetch, auth = createSupabaseAuthAdmin({ projectRef: env.projectRef, serviceKey: env.serviceKey, fetch: send });
      return { runner: createErasureWorker({
        service: serviceOf(servicePool), db, clock: deps.clock, generateId: deps.generateId, budgetMs: env.budgetMs,
        business: {
          files: createR2SiteStore(env.r2, { fetch: send, clock: deps.clock }),
          users: { tenantOf: (id) => auth.readTenantClaim(id), remove: (id) => auth.deleteUser(id) },
        },
        report: (event) => console.error("Deletion step failed", event),
      }) };
    });
