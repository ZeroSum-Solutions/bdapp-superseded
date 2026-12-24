// Builds the deletion worker (data-retention.md DR-11): the service pool erases, the runtime pool writes the receipt under RLS.
import { createErasureWorker, type ErasureRunSummary } from "@zs/core";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import type { ErasureEnv } from "./config.js";

export const startErasure = (env: ErasureEnv, deps: { readonly clock: { now(): Date }; readonly generateId: () => string }) =>
  withDualPools(env, { runtimeApp: "zs-erasure", serviceApp: "zs-erasure-service", label: "Deletion", runtimeMax: 1 },
    ({ servicePool, db }): { runner: { run(): Promise<ErasureRunSummary> } } => ({
      runner: createErasureWorker({
        service: serviceOf(servicePool), db, clock: deps.clock, generateId: deps.generateId, budgetMs: env.budgetMs,
        report: (event) => console.error("Deletion step failed", event),
      }),
    }));
